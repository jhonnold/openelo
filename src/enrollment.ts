import type Database from "better-sqlite3";
import type { Enrollment, RatingList } from "./types.js";
import { getEngine, getLatestVersion, getVersion, getVersionById } from "./engine.js";
import { getActiveList, getActiveLists, getListById } from "./list.js";
import { supersedeMatchupsForEngine, scheduleMatchups } from "./scheduler.js";
import { archiveMatchupPgn } from "./executor.js";
import { rateList } from "./rater.js";

export interface EnrollResult extends Enrollment {
  version_changed?: boolean;
}

export function enrollEngine(
  db: Database.Database,
  engineName: string,
  listName: string,
  versionLabel?: string,
): EnrollResult {
  const engine = getEngine(db, engineName);
  const list = getActiveList(db, listName);

  const version = versionLabel
    ? getVersion(db, engineName, versionLabel)
    : getLatestVersion(db, engineName);

  if (!version) {
    throw new Error(`No versions found for engine "${engineName}".`);
  }

  const existing = db
    .prepare("SELECT * FROM enrollments WHERE list_id = ? AND engine_id = ?")
    .get(list.id, engine.id) as Enrollment | undefined;

  if (existing) {
    if (existing.version_id === version.id) {
      return { ...existing, version_changed: false };
    }

    // Version changed — do NOT update enrollment here.
    // performVersionReplacement reads the old version_id to supersede matchups,
    // then updates the enrollment itself.
    return { ...existing, version_changed: true };
  }

  const result = db
    .prepare("INSERT INTO enrollments (list_id, engine_id, version_id) VALUES (?, ?, ?)")
    .run(list.id, engine.id, version.id);

  return db.prepare("SELECT * FROM enrollments WHERE id = ?").get(result.lastInsertRowid) as EnrollResult;
}

export function dropEngine(db: Database.Database, engineName: string, listName: string): void {
  const engine = getEngine(db, engineName);
  const list = getActiveList(db, listName);

  const existing = db
    .prepare("SELECT * FROM enrollments WHERE list_id = ? AND engine_id = ?")
    .get(list.id, engine.id) as Enrollment | undefined;

  if (!existing) {
    throw new Error(`Engine "${engineName}" is not enrolled in list "${listName}".`);
  }

  db.prepare("DELETE FROM enrollments WHERE id = ?").run(existing.id);
}

export function getEnrollment(
  db: Database.Database,
  engineName: string,
  listName: string,
): Enrollment | null {
  const engine = getEngine(db, engineName);
  const list = getActiveList(db, listName);

  return (
    (db
      .prepare("SELECT * FROM enrollments WHERE list_id = ? AND engine_id = ?")
      .get(list.id, engine.id) as Enrollment | undefined) ?? null
  );
}

export function getActiveEnrollments(db: Database.Database, listName: string): Enrollment[] {
  const list = getActiveList(db, listName);
  return db.prepare("SELECT * FROM enrollments WHERE list_id = ?").all(list.id) as Enrollment[];
}

export function performVersionReplacement(
  db: Database.Database,
  engineName: string,
  listName: string,
  newVersionLabel?: string,
  wsBase?: string,
): void {
  const engine = getEngine(db, engineName);
  const list = getActiveList(db, listName);

  const enrollment = db
    .prepare("SELECT * FROM enrollments WHERE list_id = ? AND engine_id = ?")
    .get(list.id, engine.id) as Enrollment | undefined;

  if (!enrollment) return;

  const oldVersionId = enrollment.version_id;

  const newVersion = newVersionLabel
    ? getVersion(db, engineName, newVersionLabel)
    : getLatestVersion(db, engineName);

  if (!newVersion || newVersion.id === oldVersionId) return;

  // Supersede old matchups
  const superseded = supersedeMatchupsForEngine(db, list.id, oldVersionId);
  for (const matchup of superseded) {
    archiveMatchupPgn(db, matchup, wsBase);
  }

  // Update enrollment to new version
  db.prepare("UPDATE enrollments SET version_id = ? WHERE id = ?").run(newVersion.id, enrollment.id);
}

export function performDrop(
  db: Database.Database,
  engineName: string,
  listName: string,
  wsBase?: string,
): void {
  const engine = getEngine(db, engineName);
  const list = getActiveList(db, listName);

  const enrollment = db
    .prepare("SELECT * FROM enrollments WHERE list_id = ? AND engine_id = ?")
    .get(list.id, engine.id) as Enrollment | undefined;

  if (!enrollment) {
    throw new Error(`Engine "${engineName}" is not enrolled in list "${listName}".`);
  }

  // Supersede all matchups involving this engine
  const superseded = supersedeMatchupsForEngine(db, list.id, enrollment.version_id);
  for (const matchup of superseded) {
    archiveMatchupPgn(db, matchup, wsBase);
  }

  // Remove enrollment
  db.prepare("DELETE FROM enrollments WHERE id = ?").run(enrollment.id);
}

export function getListsWithEngine(db: Database.Database, engineName: string): RatingList[] {
  const engine = getEngine(db, engineName);
  const rows = db
    .prepare(
      `SELECT l.* FROM lists l
       JOIN enrollments e ON l.id = e.list_id
       WHERE e.engine_id = ? AND l.deleted_at IS NULL`,
    )
    .all(engine.id) as RatingList[];
  return rows;
}
