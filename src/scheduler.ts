import type Database from "better-sqlite3";
import type { Matchup, Batch, Enrollment } from "./types.js";
import { getActiveList } from "./list.js";

export function scheduleMatchups(
  db: Database.Database,
  listName: string,
): { matchupsCreated: number } {
  const list = getActiveList(db, listName);
  const enrollments = db
    .prepare("SELECT * FROM enrollments WHERE list_id = ?")
    .all(list.id) as Enrollment[];

  if (enrollments.length < 2) {
    return { matchupsCreated: 0 };
  }

  let matchupsCreated = 0;
  const batchCount = list.games_per_matchup / list.batch_size;

  const insertMatchup = db.prepare(
    "INSERT INTO matchups (list_id, engine_a_version_id, engine_b_version_id) VALUES (?, ?, ?)",
  );
  const insertBatch = db.prepare(
    "INSERT INTO batches (matchup_id, batch_number) VALUES (?, ?)",
  );

  const createMatchupsTransaction = db.transaction(() => {
    for (let i = 0; i < enrollments.length; i++) {
      for (let j = i + 1; j < enrollments.length; j++) {
        const vA = enrollments[i].version_id;
        const vB = enrollments[j].version_id;

        // Check if a non-superseded matchup already exists for this pair
        const existing = db
          .prepare(
            `SELECT id FROM matchups
             WHERE list_id = ? AND status != 'SUPERSEDED'
             AND ((engine_a_version_id = ? AND engine_b_version_id = ?)
               OR (engine_a_version_id = ? AND engine_b_version_id = ?))`,
          )
          .get(list.id, vA, vB, vB, vA);

        if (existing) continue;

        const result = insertMatchup.run(list.id, vA, vB);
        const matchupId = result.lastInsertRowid as number;

        for (let b = 1; b <= batchCount; b++) {
          insertBatch.run(matchupId, b);
        }

        matchupsCreated++;
      }
    }
  });

  createMatchupsTransaction();
  return { matchupsCreated };
}

export function getMatchupsForList(
  db: Database.Database,
  listName: string,
  includeSuperseded = false,
): Matchup[] {
  const list = getActiveList(db, listName);
  const query = includeSuperseded
    ? "SELECT * FROM matchups WHERE list_id = ? ORDER BY id"
    : "SELECT * FROM matchups WHERE list_id = ? AND status != 'SUPERSEDED' ORDER BY id";
  return db.prepare(query).all(list.id) as Matchup[];
}

export function getPendingBatches(db: Database.Database, listName: string): Batch[] {
  const list = getActiveList(db, listName);
  return db
    .prepare(
      `SELECT b.* FROM batches b
       JOIN matchups m ON b.matchup_id = m.id
       WHERE m.list_id = ? AND b.status IN ('PENDING', 'FAILED') AND m.status != 'SUPERSEDED'
       ORDER BY m.id, b.batch_number`,
    )
    .all(list.id) as Batch[];
}

export function getAllPendingBatches(db: Database.Database): Batch[] {
  return db
    .prepare(
      `SELECT b.* FROM batches b
       JOIN matchups m ON b.matchup_id = m.id
       JOIN lists l ON m.list_id = l.id
       WHERE b.status IN ('PENDING', 'FAILED') AND m.status != 'SUPERSEDED' AND l.deleted_at IS NULL
       ORDER BY l.id, m.id, b.batch_number`,
    )
    .all() as Batch[];
}

export function getMatchup(db: Database.Database, matchupId: number): Matchup {
  return db.prepare("SELECT * FROM matchups WHERE id = ?").get(matchupId) as Matchup;
}

export function getBatchesForMatchup(db: Database.Database, matchupId: number): Batch[] {
  return db
    .prepare("SELECT * FROM batches WHERE matchup_id = ? ORDER BY batch_number")
    .all(matchupId) as Batch[];
}

export function isMatchupComplete(db: Database.Database, matchupId: number): boolean {
  const row = db
    .prepare("SELECT COUNT(*) as count FROM batches WHERE matchup_id = ? AND status != 'COMPLETE'")
    .get(matchupId) as { count: number };
  return row.count === 0;
}

export function isListRoundRobinComplete(db: Database.Database, listName: string): boolean {
  const list = getActiveList(db, listName);

  // Must have at least one non-superseded COMPLETE matchup
  const hasComplete = db
    .prepare("SELECT COUNT(*) as count FROM matchups WHERE list_id = ? AND status = 'COMPLETE'")
    .get(list.id) as { count: number };
  if (hasComplete.count === 0) return false;

  // And no non-superseded incomplete matchups remain
  const incomplete = db
    .prepare(
      `SELECT COUNT(*) as count FROM matchups
       WHERE list_id = ? AND status != 'SUPERSEDED' AND status != 'COMPLETE'`,
    )
    .get(list.id) as { count: number };
  return incomplete.count === 0;
}

export function supersedeMatchupsForEngine(
  db: Database.Database,
  listId: number,
  versionId: number,
): Matchup[] {
  const matchups = db
    .prepare(
      `SELECT * FROM matchups
       WHERE list_id = ? AND status != 'SUPERSEDED'
       AND (engine_a_version_id = ? OR engine_b_version_id = ?)`,
    )
    .all(listId, versionId, versionId) as Matchup[];

  if (matchups.length > 0) {
    const matchupIds = matchups.map((m) => m.id);

    // Cancel any pending/failed batches for these matchups
    db.prepare(
      `UPDATE batches SET status = 'COMPLETE'
       WHERE matchup_id IN (${matchupIds.map(() => "?").join(",")})
       AND status IN ('PENDING', 'FAILED')`,
    ).run(...matchupIds);

    // Supersede the matchups themselves
    db.prepare(
      `UPDATE matchups SET status = 'SUPERSEDED'
       WHERE list_id = ? AND status != 'SUPERSEDED'
       AND (engine_a_version_id = ? OR engine_b_version_id = ?)`,
    ).run(listId, versionId, versionId);
  }

  return matchups;
}
