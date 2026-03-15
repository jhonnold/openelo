import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import fs from "fs";
import path from "path";
import os from "os";
import { getDb, initSchema, closeDb } from "../src/db.js";
import { buildOrdoArgs, createSnapshot, getLatestSnapshot, getSnapshots } from "../src/rater.js";

describe("rater", () => {
  let db: Database.Database;
  let testDir: string;

  beforeEach(() => {
    db = getDb(":memory:");
    initSchema(db);
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), "openelo-rater-test-"));

    db.prepare(
      `INSERT INTO lists (name, variant, time_control, opening_book, games_per_matchup, batch_size)
       VALUES ('test', 'standard', '1+0', '/book.epd', 100, 10)`,
    ).run();
  });

  afterEach(() => {
    closeDb();
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  it("should build ordo arguments", () => {
    const args = buildOrdoArgs("/tmp/combined.pgn", "/tmp/output");

    expect(args).toContain("-p");
    expect(args).toContain("/tmp/combined.pgn");
    expect(args).toContain("-a");
    expect(args).toContain("3500");
  });

  it("should create and retrieve a snapshot", () => {
    const snapshotDir = path.join(testDir, "snapshot-1");
    fs.mkdirSync(snapshotDir, { recursive: true });

    const snapshot = createSnapshot(db, 1, snapshotDir);
    expect(snapshot.list_id).toBe(1);
    expect(snapshot.directory).toBe(snapshotDir);

    const latest = getLatestSnapshot(db, 1);
    expect(latest).not.toBeNull();
    expect(latest!.directory).toBe(snapshotDir);
  });

  it("should return snapshots in reverse chronological order", () => {
    const dir1 = path.join(testDir, "s1");
    const dir2 = path.join(testDir, "s2");
    fs.mkdirSync(dir1, { recursive: true });
    fs.mkdirSync(dir2, { recursive: true });

    createSnapshot(db, 1, dir1);
    createSnapshot(db, 1, dir2);

    const snapshots = getSnapshots(db, 1);
    expect(snapshots).toHaveLength(2);
    // Most recent first
    expect(snapshots[0].directory).toBe(dir2);
  });
});
