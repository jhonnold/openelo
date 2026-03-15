import type Database from "better-sqlite3";
import type { RatingList, Enrollment, Variant, AdjudicationSettings } from "./types.js";

export interface CreateListOptions {
  name: string;
  variant: Variant;
  time_control: string;
  opening_book: string;
  common_uci: Record<string, string> | null;
  adjudication: AdjudicationSettings | null;
  games_per_matchup: number;
  batch_size: number;
}

export function createList(db: Database.Database, opts: CreateListOptions): RatingList {
  if (opts.games_per_matchup % opts.batch_size !== 0) {
    throw new Error(
      `games_per_matchup (${opts.games_per_matchup}) must be evenly divisible by batch_size (${opts.batch_size}).`,
    );
  }
  if (opts.batch_size % 2 !== 0) {
    throw new Error(
      `batch_size (${opts.batch_size}) must be even (fastchess plays 2 games per round for color fairness).`,
    );
  }

  const result = db
    .prepare(
      `INSERT INTO lists (name, variant, time_control, opening_book, common_uci, adjudication, games_per_matchup, batch_size)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      opts.name,
      opts.variant,
      opts.time_control,
      opts.opening_book,
      opts.common_uci ? JSON.stringify(opts.common_uci) : null,
      opts.adjudication ? JSON.stringify(opts.adjudication) : null,
      opts.games_per_matchup,
      opts.batch_size,
    );

  return getListById(db, result.lastInsertRowid as number);
}

export function getList(db: Database.Database, name: string): RatingList {
  const row = db.prepare("SELECT * FROM lists WHERE name = ?").get(name) as RatingList | undefined;
  if (!row) throw new Error(`Rating list "${name}" not found.`);
  return deserializeList(row);
}

export function getActiveList(db: Database.Database, name: string): RatingList {
  const list = getList(db, name);
  if (list.deleted_at) throw new Error(`Rating list "${name}" has been removed.`);
  return list;
}

export function getListById(db: Database.Database, id: number): RatingList {
  const row = db.prepare("SELECT * FROM lists WHERE id = ?").get(id) as RatingList;
  return deserializeList(row);
}

export function getActiveLists(db: Database.Database): RatingList[] {
  const rows = db.prepare("SELECT * FROM lists WHERE deleted_at IS NULL ORDER BY name").all() as RatingList[];
  return rows.map(deserializeList);
}

export function softDeleteList(db: Database.Database, name: string): void {
  const list = getList(db, name);
  db.prepare("UPDATE lists SET deleted_at = datetime('now') WHERE id = ?").run(list.id);
}

export function getListEnrollments(
  db: Database.Database,
  listId: number,
): Enrollment[] {
  return db.prepare("SELECT * FROM enrollments WHERE list_id = ?").all(listId) as Enrollment[];
}

function deserializeList(row: RatingList): RatingList {
  return {
    ...row,
    common_uci: row.common_uci ? JSON.parse(row.common_uci as unknown as string) : null,
    adjudication: row.adjudication ? JSON.parse(row.adjudication as unknown as string) : null,
  };
}
