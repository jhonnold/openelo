import { describe, it, expect, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import Database from "better-sqlite3";
import { initSchema, getDb, closeDb } from "../src/db.js";

describe("database", () => {
  afterEach(() => {
    closeDb();
  });

  it("should initialize schema on in-memory database", () => {
    const db = getDb(":memory:");
    initSchema(db);

    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all() as { name: string }[];
    const tableNames = tables.map((t) => t.name);

    expect(tableNames).toContain("engines");
    expect(tableNames).toContain("engine_versions");
    expect(tableNames).toContain("lists");
    expect(tableNames).toContain("enrollments");
    expect(tableNames).toContain("matchups");
    expect(tableNames).toContain("batches");
    expect(tableNames).toContain("snapshots");
  });

  it("should enable WAL mode on file-backed database", () => {
    // WAL mode does not work with :memory: databases — use a temp file
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "openelo-db-test-"));
    const dbPath = path.join(tmpDir, "test.db");
    try {
      const db = getDb(dbPath);
      initSchema(db);

      const result = db.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
      expect(result.journal_mode).toBe("wal");
    } finally {
      closeDb();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("should enforce foreign keys", () => {
    const db = getDb(":memory:");
    initSchema(db);

    const result = db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number };
    expect(result.foreign_keys).toBe(1);
  });
});
