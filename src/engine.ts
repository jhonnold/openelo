import type Database from "better-sqlite3";
import type { Engine, EngineVersion } from "./types.js";

export function addEngine(
  db: Database.Database,
  name: string,
  binaryPath: string,
  versionLabel: string,
  uciOptions?: Record<string, string>,
): Engine {
  const existing = db.prepare("SELECT * FROM engines WHERE name = ?").get(name) as Engine | undefined;
  if (existing) {
    throw new Error(`Engine "${name}" already exists. Use addVersion() to add a new version.`);
  }

  const result = db
    .prepare("INSERT INTO engines (name, uci_options) VALUES (?, ?)")
    .run(name, uciOptions ? JSON.stringify(uciOptions) : null);
  const engineId = result.lastInsertRowid as number;

  db.prepare("INSERT INTO engine_versions (engine_id, label, binary_path) VALUES (?, ?, ?)").run(
    engineId,
    versionLabel,
    binaryPath,
  );

  return getEngineById(db, engineId);
}

export function setEngineUciOptions(
  db: Database.Database,
  engineName: string,
  uciOptions: Record<string, string>,
): void {
  const engine = getEngine(db, engineName);
  db.prepare("UPDATE engines SET uci_options = ? WHERE id = ?").run(JSON.stringify(uciOptions), engine.id);
}

export function addVersion(
  db: Database.Database,
  engineName: string,
  binaryPath: string,
  versionLabel: string,
): EngineVersion {
  const engine = getEngine(db, engineName);

  const existing = db
    .prepare("SELECT * FROM engine_versions WHERE engine_id = ? AND label = ?")
    .get(engine.id, versionLabel);
  if (existing) {
    throw new Error(`Version "${versionLabel}" already exists for engine "${engineName}".`);
  }

  const result = db
    .prepare("INSERT INTO engine_versions (engine_id, label, binary_path) VALUES (?, ?, ?)")
    .run(engine.id, versionLabel, binaryPath);

  return db.prepare("SELECT * FROM engine_versions WHERE id = ?").get(result.lastInsertRowid) as EngineVersion;
}

export function getEngine(db: Database.Database, name: string): Engine {
  const engine = db.prepare("SELECT * FROM engines WHERE name = ?").get(name) as Engine | undefined;
  if (!engine) {
    throw new Error(`Engine "${name}" not found.`);
  }
  return deserializeEngine(engine);
}

export function getEngineById(db: Database.Database, id: number): Engine {
  return deserializeEngine(db.prepare("SELECT * FROM engines WHERE id = ?").get(id) as Engine);
}

function deserializeEngine(row: Engine): Engine {
  return {
    ...row,
    uci_options: row.uci_options ? JSON.parse(row.uci_options as unknown as string) : null,
  };
}

export function listEngines(db: Database.Database): Engine[] {
  return db.prepare("SELECT * FROM engines ORDER BY name").all() as Engine[];
}

export function getVersions(db: Database.Database, engineName: string): EngineVersion[] {
  const engine = getEngine(db, engineName);
  return db
    .prepare("SELECT * FROM engine_versions WHERE engine_id = ? ORDER BY id")
    .all(engine.id) as EngineVersion[];
}

export function getLatestVersion(db: Database.Database, engineName: string): EngineVersion | null {
  const engine = getEngine(db, engineName);
  return (
    (db
      .prepare("SELECT * FROM engine_versions WHERE engine_id = ? ORDER BY id DESC LIMIT 1")
      .get(engine.id) as EngineVersion | undefined) ?? null
  );
}

export function getVersion(db: Database.Database, engineName: string, label: string): EngineVersion {
  const engine = getEngine(db, engineName);
  const version = db
    .prepare("SELECT * FROM engine_versions WHERE engine_id = ? AND label = ?")
    .get(engine.id, label) as EngineVersion | undefined;
  if (!version) {
    throw new Error(`Version "${label}" not found for engine "${engineName}".`);
  }
  return version;
}

export function getVersionById(db: Database.Database, id: number): EngineVersion {
  return db.prepare("SELECT * FROM engine_versions WHERE id = ?").get(id) as EngineVersion;
}

export function isEngineEnrolled(db: Database.Database, engineName: string): boolean {
  const engine = getEngine(db, engineName);
  const row = db
    .prepare(
      "SELECT COUNT(*) as count FROM enrollments e JOIN lists l ON e.list_id = l.id WHERE e.engine_id = ? AND l.deleted_at IS NULL",
    )
    .get(engine.id) as { count: number };
  return row.count > 0;
}

export function removeEngine(db: Database.Database, engineName: string): void {
  const engine = getEngine(db, engineName);
  if (isEngineEnrolled(db, engineName)) {
    throw new Error(`Engine "${engineName}" is enrolled in one or more lists. Drop it from all lists first.`);
  }

  db.prepare("DELETE FROM engine_versions WHERE engine_id = ?").run(engine.id);
  db.prepare("DELETE FROM engines WHERE id = ?").run(engine.id);
}
