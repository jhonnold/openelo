import { spawn } from "child_process";
import type Database from "better-sqlite3";
import type { Snapshot, Matchup } from "./types.js";
import { getActiveList } from "./list.js";
import * as workspace from "./workspace.js";
import fs from "fs";
import path from "path";

export function buildOrdoArgs(combinedPgnPath: string, outputDir: string): string[] {
  return [
    "-p", combinedPgnPath,
    "-a", "0.0",
    "-W",
    "-n", "8",
    "--anchor", "first",
    "-s", "1000",
    "-U", "0,1,2,3,4,5",
    "-o", path.join(outputDir, "ratings.txt"),
    "-J", path.join(outputDir, "ratings.csv"),
    "-c", path.join(outputDir, "crosstable.txt"),
  ];
}

export function runOrdo(args: string[]): Promise<{ success: boolean; error?: string }> {
  return new Promise((resolve) => {
    const proc = spawn("ordo", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";

    proc.stderr.on("data", (data) => {
      stderr += data.toString();
    });

    proc.on("close", (code) => {
      if (code === 0) {
        resolve({ success: true });
      } else {
        resolve({ success: false, error: stderr || `ordo exited with code ${code}` });
      }
    });

    proc.on("error", (err) => {
      resolve({ success: false, error: err.message });
    });
  });
}

export async function rateList(
  db: Database.Database,
  listName: string,
  wsBase?: string,
): Promise<Snapshot | null> {
  const list = getActiveList(db, listName);

  // Get all current (non-superseded) COMPLETE matchups
  const matchups = db
    .prepare("SELECT * FROM matchups WHERE list_id = ? AND status = 'COMPLETE'")
    .all(list.id) as Matchup[];

  if (matchups.length === 0) {
    return null;
  }

  // Combine all matchup PGNs into one file
  const snapshotTimestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const snapshotDir = path.join(workspace.getListSnapshotsDir(listName, wsBase), snapshotTimestamp);
  fs.mkdirSync(snapshotDir, { recursive: true });

  const combinedPgnPath = path.join(snapshotDir, "combined.pgn");

  // Synchronous write — matches better-sqlite3's sync model and avoids race conditions
  let combined = "";
  for (const matchup of matchups) {
    if (matchup.pgn_path && fs.existsSync(matchup.pgn_path)) {
      combined += fs.readFileSync(matchup.pgn_path, "utf-8");
      combined += "\n";
    }
  }
  fs.writeFileSync(combinedPgnPath, combined);

  // Run ordo
  const ordoArgs = buildOrdoArgs(combinedPgnPath, snapshotDir);
  const result = await runOrdo(ordoArgs);

  if (!result.success) {
    console.error(`Ordo failed: ${result.error}`);
    return null;
  }

  return createSnapshot(db, list.id, snapshotDir);
}

export function createSnapshot(db: Database.Database, listId: number, directory: string): Snapshot {
  const result = db
    .prepare("INSERT INTO snapshots (list_id, directory) VALUES (?, ?)")
    .run(listId, directory);

  return db.prepare("SELECT * FROM snapshots WHERE id = ?").get(result.lastInsertRowid) as Snapshot;
}

export function getLatestSnapshot(db: Database.Database, listId: number): Snapshot | null {
  return (
    (db
      .prepare("SELECT * FROM snapshots WHERE list_id = ? ORDER BY id DESC LIMIT 1")
      .get(listId) as Snapshot | undefined) ?? null
  );
}

export function getSnapshots(db: Database.Database, listId: number): Snapshot[] {
  return db
    .prepare("SELECT * FROM snapshots WHERE list_id = ? ORDER BY id DESC")
    .all(listId) as Snapshot[];
}
