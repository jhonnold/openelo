import Database from "better-sqlite3";

let _db: Database.Database | null = null;

export function getDb(path: string): Database.Database {
  if (_db) return _db;

  _db = new Database(path);
  _db.pragma("journal_mode = WAL");
  _db.pragma("foreign_keys = ON");
  return _db;
}

export function closeDb(): void {
  if (_db) {
    _db.close();
    _db = null;
  }
}

export function initSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS engines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      uci_options TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS engine_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      engine_id INTEGER NOT NULL REFERENCES engines(id),
      label TEXT NOT NULL,
      binary_path TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(engine_id, label)
    );

    CREATE TABLE IF NOT EXISTS lists (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      variant TEXT NOT NULL,
      time_control TEXT NOT NULL,
      opening_book TEXT NOT NULL,
      common_uci TEXT,
      adjudication TEXT,
      games_per_matchup INTEGER NOT NULL,
      batch_size INTEGER NOT NULL,
      deleted_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS enrollments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      list_id INTEGER NOT NULL REFERENCES lists(id),
      engine_id INTEGER NOT NULL REFERENCES engines(id),
      version_id INTEGER NOT NULL REFERENCES engine_versions(id),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(list_id, engine_id)
    );

    CREATE TABLE IF NOT EXISTS matchups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      list_id INTEGER NOT NULL REFERENCES lists(id),
      engine_a_version_id INTEGER NOT NULL REFERENCES engine_versions(id),
      engine_b_version_id INTEGER NOT NULL REFERENCES engine_versions(id),
      status TEXT NOT NULL DEFAULT 'PENDING',
      pgn_path TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS batches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      matchup_id INTEGER NOT NULL REFERENCES matchups(id),
      batch_number INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING',
      pgn_path TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(matchup_id, batch_number)
    );

    CREATE TABLE IF NOT EXISTS snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      list_id INTEGER NOT NULL REFERENCES lists(id),
      timestamp TEXT NOT NULL DEFAULT (datetime('now')),
      directory TEXT NOT NULL
    );
  `);
}
