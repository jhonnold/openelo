import os from "os";
import type Database from "better-sqlite3";
import type { Batch, Matchup } from "./types.js";
import { acquireLock, releaseLock } from "./lock.js";
import { recoverCrashedBatches } from "./recovery.js";
import {
  getPendingBatches,
  getMatchup,
  getBatchesForMatchup,
  isMatchupComplete,
  isListRoundRobinComplete,
  getMatchupsForList,
} from "./scheduler.js";
import { executeBatch, consolidateMatchupPgn } from "./executor.js";
import { rateList } from "./rater.js";
import { getActiveLists, getActiveList } from "./list.js";
import { getLockPath } from "./workspace.js";
import chalk from "chalk";

let shutdownRequested = false;

export function requestShutdown(): void {
  shutdownRequested = true;
}

export function isShutdownRequested(): boolean {
  return shutdownRequested;
}

export async function runExecution(
  db: Database.Database,
  listName?: string,
  wsBase?: string,
  availableThreads?: number,
): Promise<void> {
  const lockPath = getLockPath(wsBase);

  acquireLock(lockPath);
  shutdownRequested = false;

  // Install SIGINT handler — prevents default behavior (which would kill child process)
  const sigintHandler = () => {
    if (shutdownRequested) {
      // Second Ctrl+C — force exit
      console.log(chalk.red("\nForce shutdown."));
      releaseLock(lockPath);
      process.exit(1);
    }
    console.log(chalk.yellow("\nGraceful shutdown requested. Finishing current batch..."));
    requestShutdown();
  };
  process.on("SIGINT", sigintHandler);

  if (availableThreads !== undefined && availableThreads > os.availableParallelism()) {
    console.log(
      chalk.yellow(
        `Warning: --concurrency ${availableThreads} exceeds available system threads (${os.availableParallelism()}).`,
      ),
    );
  }

  try {
    // Crash recovery
    const recovered = recoverCrashedBatches(db);
    if (recovered > 0) {
      console.log(`Recovered ${recovered} crashed batch(es).`);
    }

    // Determine which lists to process
    const lists = listName ? [getActiveList(db, listName)] : getActiveLists(db);

    for (const list of lists) {
      if (shutdownRequested) break;

      // Get active (non-superseded) matchups, process one at a time
      const matchups = getMatchupsForList(db, list.name);
      const incompleteMatchups = matchups.filter((m) => m.status !== "COMPLETE");

      if (incompleteMatchups.length === 0) {
        // Check if we need to rate (all matchups complete)
        if (matchups.length > 0 && isListRoundRobinComplete(db, list.name)) {
          console.log(`Round-robin complete for list "${list.name}". Running ordo...`);
          const snapshot = await rateList(db, list.name, wsBase);
          if (snapshot) {
            console.log(`Ratings saved to ${snapshot.directory}`);
          }
        }
        continue;
      }

      console.log(`Processing ${incompleteMatchups.length} incomplete matchup(s) for list "${list.name}"...`);

      for (const matchup of incompleteMatchups) {
        if (shutdownRequested) break;

        // Process all batches for this matchup (with retries) before moving to next
        await processMatchup(db, matchup, wsBase, availableThreads);

        // After matchup completes, consolidate (even during shutdown — spec requires it)
        if (isMatchupComplete(db, matchup.id)) {
          console.log(`  Matchup #${matchup.id} complete. Consolidating PGN...`);
          consolidateMatchupPgn(db, matchup.id, wsBase);
        }
      }

      // After all matchups for this list, check if round-robin is complete
      if (!shutdownRequested && isListRoundRobinComplete(db, list.name)) {
        console.log(`Round-robin complete for list "${list.name}". Running ordo...`);
        const snapshot = await rateList(db, list.name, wsBase);
        if (snapshot) {
          console.log(`Ratings saved to ${snapshot.directory}`);
        }
      }
    }
  } finally {
    process.removeListener("SIGINT", sigintHandler);
    releaseLock(lockPath);
  }
}

async function processMatchup(
  db: Database.Database,
  matchup: Matchup,
  wsBase?: string,
  availableThreads?: number,
): Promise<void> {
  // Re-fetch pending/failed batches for this matchup until none remain
  // This handles retries: failed batches stay in the queue and get re-attempted
  while (!shutdownRequested) {
    const pendingBatches = db
      .prepare(
        "SELECT * FROM batches WHERE matchup_id = ? AND status IN ('PENDING', 'FAILED') ORDER BY batch_number",
      )
      .all(matchup.id) as Batch[];

    if (pendingBatches.length === 0) break;

    const batchTotal = db
      .prepare("SELECT COUNT(*) as count FROM batches WHERE matchup_id = ?")
      .get(matchup.id) as { count: number };

    for (const batch of pendingBatches) {
      if (shutdownRequested) return;

      console.log(
        `  Batch ${batch.batch_number}/${batchTotal.count} for matchup #${matchup.id}...`,
      );

      const success = await executeBatch(db, batch, wsBase, availableThreads);

      if (!success) {
        console.log(chalk.red(`  Batch ${batch.batch_number} failed. Will retry.`));
        // Break inner loop to re-fetch — the failed batch is now FAILED status
        // and will be picked up again by the while loop
        break;
      }
    }
  }
}
