import { Command } from "commander";
import fs from "fs";
import path from "path";
import chalk from "chalk";
import Table from "cli-table3";
import { select, input, number, confirm } from "@inquirer/prompts";
import { ensureWorkspace, getDbPath, ensureListDirs } from "./workspace.js";
import * as workspace from "./workspace.js";
import { getDb, initSchema, closeDb } from "./db.js";
import {
  addEngine,
  addVersion,
  listEngines,
  getEngine,
  getEngineById,
  getVersions,
  getVersionById,
  removeEngine,
  setEngineUciOptions,
} from "./engine.js";
import { createList, getActiveList, getActiveLists, softDeleteList, getListEnrollments } from "./list.js";
import { enrollEngine, performVersionReplacement, performDrop, getListsWithEngine } from "./enrollment.js";
import { getMatchupsForList, getPendingBatches, scheduleMatchups } from "./scheduler.js";
import { runExecution } from "./runner.js";
import { rateList, getLatestSnapshot, getSnapshots } from "./rater.js";

function parseUciFlags(uci?: string[]): Record<string, string> | null {
  if (!uci || uci.length === 0) return null;
  const result: Record<string, string> = {};
  for (const pair of uci) {
    const eqIdx = pair.indexOf("=");
    if (eqIdx === -1) throw new Error(`Invalid UCI option "${pair}". Expected Key=Value format.`);
    result[pair.slice(0, eqIdx)] = pair.slice(eqIdx + 1);
  }
  return result;
}

export function createProgram(): Command {
  const program = new Command();
  program
    .name("openelo")
    .description("CLI tool for managing chess engine rating lists");

  // --- init ---
  program
    .command("init")
    .description("Initialize workspace (database, directories)")
    .action(() => {
      ensureWorkspace();
      const db = getDb(getDbPath());
      initSchema(db);
      closeDb();
      console.log("Workspace initialized at ~/.openelo/");
    });

  // --- engine ---
  const engine = program.command("engine").description("Manage engines");

  engine
    .command("add <name> <path>")
    .requiredOption("--version <label>", "Version label")
    .option("--uci <options...>", "Engine-specific UCI options as Key=Value pairs")
    .description("Register an engine with a version (or add a version to existing engine)")
    .action(async (name: string, binaryPath: string, opts: { version: string; uci?: string[] }) => {
      const db = getDb(getDbPath());
      initSchema(db);
      try {
        const uciOptions = parseUciFlags(opts.uci);
        const existing = db.prepare("SELECT * FROM engines WHERE name = ?").get(name);
        if (existing) {
          addVersion(db, name, binaryPath, opts.version);
          if (uciOptions) setEngineUciOptions(db, name, uciOptions);
          console.log(`Added version "${opts.version}" to engine "${name}".`);

          // Trigger version replacement on all lists
          const enrolledLists = getListsWithEngine(db, name);
          if (enrolledLists.length > 0) {
            console.log(`Triggering version replacement on ${enrolledLists.length} list(s)...`);
            for (const list of enrolledLists) {
              performVersionReplacement(db, name, list.name, opts.version);
              const { matchupsCreated } = scheduleMatchups(db, list.name);
              console.log(`${matchupsCreated} new matchup(s) scheduled for list "${list.name}". Run 'openelo run' to execute.`);
            }
          }
        } else {
          addEngine(db, name, binaryPath, opts.version, uciOptions ?? undefined);
          console.log(`Registered engine "${name}" with version "${opts.version}".`);
        }
      } finally {
        closeDb();
      }
    });

  engine
    .command("list")
    .description("List all engines")
    .action(() => {
      const db = getDb(getDbPath());
      initSchema(db);
      try {
        const engines = listEngines(db);
        if (engines.length === 0) {
          console.log("No engines registered.");
          return;
        }
        const table = new Table({ head: ["Name", "Versions"] });
        for (const e of engines) {
          const versions = getVersions(db, e.name);
          table.push([e.name, versions.map((v) => v.label).join(", ")]);
        }
        console.log(table.toString());
      } finally {
        closeDb();
      }
    });

  engine
    .command("versions <name>")
    .description("Show all versions of an engine")
    .action((name: string) => {
      const db = getDb(getDbPath());
      initSchema(db);
      try {
        const versions = getVersions(db, name);
        const table = new Table({ head: ["Label", "Binary Path", "Added"] });
        for (const v of versions) {
          table.push([v.label, v.binary_path, v.created_at]);
        }
        console.log(table.toString());
      } finally {
        closeDb();
      }
    });

  engine
    .command("remove <name>")
    .description("Remove an engine (blocked if enrolled in any list)")
    .action((name: string) => {
      const db = getDb(getDbPath());
      initSchema(db);
      try {
        removeEngine(db, name);
        console.log(`Removed engine "${name}".`);
      } finally {
        closeDb();
      }
    });

  // --- list ---
  const list = program.command("list").description("Manage rating lists");

  list
    .command("create <name>")
    .description("Create a rating list (interactive prompts for config)")
    .action(async (name: string) => {
      const db = getDb(getDbPath());
      initSchema(db);
      try {
        const variant = await select({
          message: "Game variant:",
          choices: [
            { value: "standard" },
            { value: "chess324" },
            { value: "chess960" },
            { value: "dfrc" },
          ],
        });

        const time_control = await input({ message: "Time control (e.g., 10+0.1):" });
        const opening_book = await input({ message: "Opening book path:" });

        const hasCommonUci = await confirm({ message: "Set common UCI options (Threads, Hash, etc.)?" });
        let common_uci: Record<string, string> | null = null;
        if (hasCommonUci) {
          common_uci = {};
          const threads = await input({ message: "Threads:", default: "1" });
          const hash = await input({ message: "Hash (MB):", default: "64" });
          common_uci["Threads"] = threads;
          common_uci["Hash"] = hash;
          let addMore = await confirm({ message: "Add more UCI options?", default: false });
          while (addMore) {
            const key = await input({ message: "Option name:" });
            const val = await input({ message: `Value for ${key}:` });
            common_uci[key] = val;
            addMore = await confirm({ message: "Add more UCI options?", default: false });
          }
        }

        const hasAdjudication = await confirm({ message: "Configure adjudication?" });
        let adjudication = null;
        if (hasAdjudication) {
          adjudication: {};
          const adj: any = {};
          const hasDraw = await confirm({ message: "Enable draw adjudication?" });
          if (hasDraw) {
            const move_number = await number({ message: "Draw: minimum move number:", default: 40 });
            const move_count = await number({ message: "Draw: consecutive move count:", default: 8 });
            const score = await number({ message: "Draw: max abs score (cp):", default: 10 });
            adj.draw = { move_number, move_count, score };
          }
          const hasResign = await confirm({ message: "Enable resign adjudication?" });
          if (hasResign) {
            const move_count = await number({ message: "Resign: consecutive move count:", default: 3 });
            const score = await number({ message: "Resign: score threshold (cp):", default: 700 });
            adj.resign = { move_count, score };
          }
          const hasSyzygy = await confirm({ message: "Enable syzygy tablebase adjudication?" });
          if (hasSyzygy) {
            const syzygy_path = await input({ message: "Syzygy tablebase path:" });
            adj.syzygy_path = syzygy_path;
          }
          adjudication = Object.keys(adj).length > 0 ? adj : null;
        }

        const games_per_matchup = (await number({ message: "Games per matchup:", default: 1000 }))!;
        const batch_size = (await number({ message: "Batch size:", default: 10 }))!;

        const newList = createList(db, {
          name,
          variant: variant as any,
          time_control,
          opening_book,
          common_uci,
          adjudication,
          games_per_matchup,
          batch_size,
        });

        ensureListDirs(name);
        console.log(`Created rating list "${newList.name}".`);
      } finally {
        closeDb();
      }
    });

  list
    .command("show <name>")
    .description("Show config, enrollments, completion status")
    .action((name: string) => {
      const db = getDb(getDbPath());
      initSchema(db);
      try {
        const l = getActiveList(db, name);
        console.log(chalk.bold(`Rating List: ${l.name}`));
        console.log(`  Variant:          ${l.variant}`);
        console.log(`  Time Control:     ${l.time_control}`);
        console.log(`  Opening Book:     ${l.opening_book}`);
        console.log(`  Games/Matchup:    ${l.games_per_matchup}`);
        console.log(`  Batch Size:       ${l.batch_size}`);
        if (l.common_uci) console.log(`  Common UCI:       ${JSON.stringify(l.common_uci)}`);
        if (l.adjudication) console.log(`  Adjudication:     ${JSON.stringify(l.adjudication)}`);

        const enrollments = getListEnrollments(db, l.id);
        if (enrollments.length > 0) {
          console.log(chalk.bold("\nEnrolled Engines:"));
          const table = new Table({ head: ["Engine", "Version", "Binary"] });
          for (const e of enrollments) {
            const version = getVersionById(db, e.version_id);
            const eng = getEngineById(db, version.engine_id);
            table.push([eng.name, version.label, version.binary_path]);
          }
          console.log(table.toString());
        }

        const matchups = db
          .prepare("SELECT status, COUNT(*) as count FROM matchups WHERE list_id = ? AND status != 'SUPERSEDED' GROUP BY status")
          .all(l.id) as { status: string; count: number }[];
        if (matchups.length > 0) {
          console.log(chalk.bold("\nCompletion:"));
          for (const row of matchups) {
            console.log(`  ${row.status}: ${row.count} matchup(s)`);
          }
          const pendingBatches = db
            .prepare(
              `SELECT COUNT(*) as count FROM batches b JOIN matchups m ON b.matchup_id = m.id
               WHERE m.list_id = ? AND b.status IN ('PENDING','FAILED') AND m.status != 'SUPERSEDED'`,
            )
            .get(l.id) as { count: number };
          console.log(`  Pending batches: ${pendingBatches.count}`);
        }
      } finally {
        closeDb();
      }
    });

  list
    .command("remove <name>")
    .description("Soft-delete a rating list (preserves data on disk)")
    .action((name: string) => {
      const db = getDb(getDbPath());
      initSchema(db);
      try {
        softDeleteList(db, name);
        console.log(`Removed rating list "${name}" (data preserved on disk).`);
      } finally {
        closeDb();
      }
    });

  // --- enroll ---
  program
    .command("enroll <engine> <list>")
    .option("--version <v>", "Specific version to enroll")
    .description("Add engine to a rating list (blocks, auto-runs)")
    .action(async (engineName: string, listName: string, opts: { version?: string }) => {
      const db = getDb(getDbPath());
      initSchema(db);
      try {
        const result = enrollEngine(db, engineName, listName, opts.version);
        if (result.version_changed) {
          console.log(`Updating "${engineName}" to new version on list "${listName}".`);
          performVersionReplacement(db, engineName, listName, opts.version);
        } else if (result.version_changed === false) {
          console.log(`"${engineName}" is already enrolled at the same version. No changes.`);
          return;
        } else {
          console.log(`Enrolled "${engineName}" in list "${listName}".`);
        }

        const { matchupsCreated } = scheduleMatchups(db, listName);
        if (matchupsCreated > 0) {
          console.log(`${matchupsCreated} new matchup(s) scheduled for list "${listName}". Run 'openelo run' to execute.`);
        }
      } finally {
        closeDb();
      }
    });

  // --- drop ---
  program
    .command("drop <engine> <list>")
    .description("Remove engine from a rating list (supersedes matchups + re-rates)")
    .action(async (engineName: string, listName: string) => {
      const db = getDb(getDbPath());
      initSchema(db);
      try {
        performDrop(db, engineName, listName);
        console.log(`Dropped "${engineName}" from list "${listName}".`);

        // Re-rate with remaining engines
        const snapshot = await rateList(db, listName);
        if (snapshot) {
          console.log(`Ratings updated. Snapshot saved to ${snapshot.directory}`);
        }
      } finally {
        closeDb();
      }
    });

  // --- run ---
  program
    .command("run [list]")
    .description("Resume execution of pending batches (blocks; all lists if omitted)")
    .option("--concurrency <n>", "Max system threads available for engine concurrency", parseInt)
    .action(async (listName: string | undefined, opts: { concurrency?: number }) => {
      const db = getDb(getDbPath());
      initSchema(db);
      try {
        await runExecution(db, listName, undefined, opts.concurrency);
      } finally {
        closeDb();
      }
    });

  // --- status ---
  program
    .command("status [list]")
    .description("Show progress: pending/running/complete matchups")
    .action((listName?: string) => {
      const db = getDb(getDbPath());
      initSchema(db);
      try {
        const lists = listName ? [getActiveList(db, listName)] : getActiveLists(db);

        if (lists.length === 0) {
          console.log("No active rating lists.");
          return;
        }

        for (const l of lists) {
          console.log(chalk.bold(`\nList: ${l.name}`));
          const matchups = getMatchupsForList(db, l.name);
          const pending = matchups.filter((m) => m.status === "PENDING").length;
          const inProgress = matchups.filter((m) => m.status === "IN_PROGRESS").length;
          const complete = matchups.filter((m) => m.status === "COMPLETE").length;

          console.log(`  Matchups: ${complete} complete, ${inProgress} in progress, ${pending} pending (${matchups.length} total)`);

          const pendingBatches = getPendingBatches(db, l.name);
          console.log(`  Pending batches: ${pendingBatches.length}`);

          const snapshot = getLatestSnapshot(db, l.id);
          if (snapshot) {
            console.log(`  Latest snapshot: ${snapshot.timestamp}`);
          } else {
            console.log(`  No ratings available yet.`);
          }
        }
      } finally {
        closeDb();
      }
    });

  // --- rate ---
  program
    .command("rate <list>")
    .description("Force (re)run ordo rating calculation on a list")
    .action(async (listName: string) => {
      const db = getDb(getDbPath());
      initSchema(db);
      try {
        const l = getActiveList(db, listName);
        const incomplete = db
          .prepare(
            "SELECT COUNT(*) as count FROM matchups WHERE list_id = ? AND status != 'COMPLETE' AND status != 'SUPERSEDED'",
          )
          .get(l.id) as { count: number };
        if (incomplete.count > 0) {
          console.log(chalk.yellow(`Warning: ${incomplete.count} matchup(s) are not yet complete. Rating with available data.`));
        }

        const snapshot = await rateList(db, listName);
        if (snapshot) {
          console.log(`Ratings updated. Snapshot saved to ${snapshot.directory}`);
        } else {
          console.log("No completed matchups to rate.");
        }
      } finally {
        closeDb();
      }
    });

  // --- ratings ---
  program
    .command("ratings <list>")
    .description("Show latest rating snapshot")
    .action((listName: string) => {
      const db = getDb(getDbPath());
      initSchema(db);
      try {
        const l = getActiveList(db, listName);
        const snapshot = getLatestSnapshot(db, l.id);
        if (!snapshot) {
          console.log("No ratings available. The round-robin must be fully complete first.");
          return;
        }

        const ratingsPath = path.join(snapshot.directory, "ratings.txt");
        if (fs.existsSync(ratingsPath)) {
          console.log(fs.readFileSync(ratingsPath, "utf-8"));
        } else {
          console.log(`Snapshot at ${snapshot.directory}`);
        }
      } finally {
        closeDb();
      }
    });

  // --- history ---
  program
    .command("history <list>")
    .description("Show historical rating snapshots")
    .action((listName: string) => {
      const db = getDb(getDbPath());
      initSchema(db);
      try {
        const l = getActiveList(db, listName);
        const snapshots = getSnapshots(db, l.id);
        if (snapshots.length === 0) {
          console.log("No snapshots available.");
          return;
        }

        const table = new Table({ head: ["#", "Timestamp", "Directory"] });
        snapshots.forEach((s, i) => {
          table.push([String(i + 1), s.timestamp, s.directory]);
        });
        console.log(table.toString());
      } finally {
        closeDb();
      }
    });

  // --- export ---
  program
    .command("export <list>")
    .description("Export PGNs, ratings CSV, cross-table")
    .action((listName: string) => {
      const db = getDb(getDbPath());
      initSchema(db);
      try {
        const l = getActiveList(db, listName);
        const snapshot = getLatestSnapshot(db, l.id);

        console.log(chalk.bold("Export paths:"));
        console.log(`  PGN directory:   ${workspace.getListPgnDir(listName)}`);
        if (snapshot) {
          console.log(`  Latest snapshot: ${snapshot.directory}`);
          const csvPath = path.join(snapshot.directory, "ratings.csv");
          if (fs.existsSync(csvPath)) {
            console.log(`  Ratings CSV:     ${csvPath}`);
          }
          const crossPath = path.join(snapshot.directory, "crosstable.txt");
          if (fs.existsSync(crossPath)) {
            console.log(`  Cross-table:     ${crossPath}`);
          }
        } else {
          console.log("  No snapshots available yet.");
        }
      } finally {
        closeDb();
      }
    });

  return program;
}
