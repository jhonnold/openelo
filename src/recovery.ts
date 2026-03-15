import type Database from "better-sqlite3";

export function recoverCrashedBatches(db: Database.Database): number {
  const result = db
    .prepare("UPDATE batches SET status = 'PENDING', pgn_path = NULL WHERE status = 'RUNNING'")
    .run();

  return result.changes;
}
