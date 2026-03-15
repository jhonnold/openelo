import { spawn } from "child_process";
import os from "os";
import type Database from "better-sqlite3";
import type { RatingList, Matchup, Batch, EngineVersion } from "./types.js";
import { getVersionById, getEngineById } from "./engine.js";
import { getMatchup, getBatchesForMatchup, isMatchupComplete, isListRoundRobinComplete } from "./scheduler.js";
import { getListById } from "./list.js";
import * as workspace from "./workspace.js";
import fs from "fs";
import path from "path";
import { calibrateTcScaling, scaleTc } from "./calibration.js";

export interface EngineInfo extends EngineVersion {
  engine_name: string;
  engine_uci: Record<string, string> | null;
}

export function getEngineInfo(db: Database.Database, versionId: number): EngineInfo {
  const version = getVersionById(db, versionId);
  const engine = getEngineById(db, version.engine_id);
  return {
    ...version,
    engine_name: engine.name,
    engine_uci: engine.uci_options,
  };
}

export function computeConcurrency(uciOptions: Record<string, string>, availableThreads?: number): number {
  const threadsPerEngine = Math.max(1, parseInt(uciOptions["Threads"] ?? "1", 10) || 1);
  const systemThreads = availableThreads ?? (os.availableParallelism() - 1);
  return Math.max(1, Math.floor(systemThreads / threadsPerEngine));
}

export function buildFastchessArgs(
  list: RatingList,
  engineA: EngineInfo,
  engineB: EngineInfo,
  pgnOutPath: string,
  concurrency: number,
  tcOverride?: string,
): string[] {
  const args: string[] = [];

  // Engine A
  args.push("-engine", `cmd=${engineA.binary_path}`, `name=${engineA.engine_name}-${engineA.label}`);
  const uciA = mergeUciOptions(engineA.engine_uci, list.common_uci);
  for (const [key, val] of Object.entries(uciA)) {
    args.push(`option.${key}=${val}`);
  }

  // Engine B
  args.push("-engine", `cmd=${engineB.binary_path}`, `name=${engineB.engine_name}-${engineB.label}`);
  const uciB = mergeUciOptions(engineB.engine_uci, list.common_uci);
  for (const [key, val] of Object.entries(uciB)) {
    args.push(`option.${key}=${val}`);
  }

  args.push("-concurrency", String(concurrency));

  // Common settings
  args.push("-each", `tc=${tcOverride ?? list.time_control}`);

  // Use -rounds N -repeat to play 2*N games (each round = 2 games with color swap)
  // batch_size must be even (enforced at list creation)
  const rounds = list.batch_size / 2;
  args.push("-rounds", String(rounds), "-repeat");

  // Variant
  if (list.variant !== "standard") {
    const variantMap: Record<string, string> = {
      chess960: "fischerandom",
      chess324: "fischerandom",
      dfrc: "fischerandom",
    };
    args.push("-variant", variantMap[list.variant] ?? list.variant);
  }

  // Opening book
  args.push("-openings", `file=${list.opening_book}`, "format=epd", "order=random");

  // PGN output
  args.push("-pgnout", `file=${pgnOutPath}`);

  // Adjudication
  if (list.adjudication) {
    if (list.adjudication.draw) {
      const d = list.adjudication.draw;
      args.push("-draw", `movenumber=${d.move_number}`, `movecount=${d.move_count}`, `score=${d.score}`);
    }
    if (list.adjudication.resign) {
      const r = list.adjudication.resign;
      args.push("-resign", `movecount=${r.move_count}`, `score=${r.score}`);
    }
    if (list.adjudication.syzygy_path) {
      args.push("-syzygy", `path=${list.adjudication.syzygy_path}`);
    }
  }

  // Recover (for crash safety)
  args.push("-recover");

  return args;
}

// List-level common_uci overrides engine-level uci_options
function mergeUciOptions(
  engineUci: Record<string, string> | null,
  commonUci: Record<string, string> | null,
): Record<string, string> {
  return { ...(engineUci ?? {}), ...(commonUci ?? {}) };
}

// Track the active child process so SIGINT handler can wait for it
let activeChildProcess: ReturnType<typeof spawn> | null = null;

export function getActiveChildProcess(): ReturnType<typeof spawn> | null {
  return activeChildProcess;
}

export function runFastchess(args: string[], cwd?: string): Promise<{ success: boolean; error?: string }> {
  return new Promise((resolve) => {
    const proc = spawn("fastchess", args, { stdio: ["ignore", "pipe", "pipe"], cwd });
    activeChildProcess = proc;
    let stderr = "";

    proc.stderr.on("data", (data) => {
      stderr += data.toString();
    });

    proc.on("close", (code) => {
      activeChildProcess = null;
      if (code === 0) {
        resolve({ success: true });
      } else {
        resolve({ success: false, error: stderr || `fastchess exited with code ${code}` });
      }
    });

    proc.on("error", (err) => {
      activeChildProcess = null;
      resolve({ success: false, error: err.message });
    });
  });
}

export async function executeBatch(
  db: Database.Database,
  batch: Batch,
  wsBase?: string,
  availableThreads?: number,
): Promise<boolean> {
  const matchup = getMatchup(db, batch.matchup_id);
  const list = getListById(db, matchup.list_id);
  const engineA = getEngineInfo(db, matchup.engine_a_version_id);
  const engineB = getEngineInfo(db, matchup.engine_b_version_id);

  const batchPgnPath = path.join(
    workspace.getListBatchesDir(list.name, wsBase),
    `${matchup.id}-batch-${String(batch.batch_number).padStart(3, "0")}.pgn`,
  );

  // Mark batch as RUNNING, matchup as IN_PROGRESS
  db.prepare("UPDATE batches SET status = 'RUNNING' WHERE id = ?").run(batch.id);
  if (matchup.status === "PENDING") {
    db.prepare("UPDATE matchups SET status = 'IN_PROGRESS' WHERE id = ?").run(matchup.id);
  }

  const mergedUci = mergeUciOptions(engineA.engine_uci, mergeUciOptions(engineB.engine_uci, list.common_uci));
  const concurrency = computeConcurrency(mergedUci, availableThreads);

  // Calibrate TC for concurrency-induced CPU slowdown
  const factor = await calibrateTcScaling(engineA, engineB, concurrency, list.common_uci);
  const tc = factor > 1.0 ? scaleTc(list.time_control, factor) : undefined;

  if (factor > 1.0) {
    console.log(`  TC scaled ${factor.toFixed(2)}x: ${list.time_control} → ${tc}`);
  }

  const args = buildFastchessArgs(list, engineA, engineB, batchPgnPath, concurrency, tc);
  const result = await runFastchess(args, workspace.getListBatchesDir(list.name, wsBase));

  if (result.success) {
    db.prepare("UPDATE batches SET status = 'COMPLETE', pgn_path = ? WHERE id = ?").run(batchPgnPath, batch.id);
    return true;
  } else {
    // Discard partial PGN
    try {
      fs.unlinkSync(batchPgnPath);
    } catch {}
    db.prepare("UPDATE batches SET status = 'FAILED', pgn_path = NULL WHERE id = ?").run(batch.id);
    return false;
  }
}

export function consolidateMatchupPgn(
  db: Database.Database,
  matchupId: number,
  wsBase?: string,
): void {
  const matchup = getMatchup(db, matchupId);
  const list = getListById(db, matchup.list_id);
  const engineA = getEngineInfo(db, matchup.engine_a_version_id);
  const engineB = getEngineInfo(db, matchup.engine_b_version_id);
  const batches = getBatchesForMatchup(db, matchupId);

  const consolidatedName = `${engineA.engine_name}-${engineA.label}-vs-${engineB.engine_name}-${engineB.label}.pgn`;
  const consolidatedPath = path.join(workspace.getListPgnDir(list.name, wsBase), consolidatedName);

  // Concatenate all batch PGNs (synchronous — matches better-sqlite3's sync model)
  let combined = "";
  for (const batch of batches) {
    if (batch.pgn_path && fs.existsSync(batch.pgn_path)) {
      combined += fs.readFileSync(batch.pgn_path, "utf-8");
      combined += "\n";
    }
  }
  fs.writeFileSync(consolidatedPath, combined);

  // Clean up batch PGNs
  for (const batch of batches) {
    if (batch.pgn_path) {
      try {
        fs.unlinkSync(batch.pgn_path);
      } catch {}
    }
  }

  // Update matchup
  db.prepare("UPDATE matchups SET status = 'COMPLETE', pgn_path = ? WHERE id = ?").run(
    consolidatedPath,
    matchupId,
  );
}

export function archiveMatchupPgn(
  db: Database.Database,
  matchup: Matchup,
  wsBase?: string,
): void {
  if (!matchup.pgn_path) return;

  const list = getListById(db, matchup.list_id);
  const archiveDir = workspace.getListArchiveDir(list.name, wsBase);
  fs.mkdirSync(archiveDir, { recursive: true });

  const destPath = path.join(archiveDir, path.basename(matchup.pgn_path));
  try {
    fs.renameSync(matchup.pgn_path, destPath);
  } catch {}
}
