import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { getDb, initSchema, closeDb } from "../src/db.js";
import { recoverCrashedBatches } from "../src/recovery.js";

describe("recovery", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = getDb(":memory:");
    initSchema(db);

    // Set up engine, list, enrollment, matchup, and batches
    db.prepare("INSERT INTO engines (name) VALUES ('sf')").run();
    db.prepare("INSERT INTO engines (name) VALUES ('lc0')").run();
    db.prepare("INSERT INTO engine_versions (engine_id, label, binary_path) VALUES (1, '17', '/sf')").run();
    db.prepare("INSERT INTO engine_versions (engine_id, label, binary_path) VALUES (2, '30', '/lc0')").run();
    db.prepare(
      `INSERT INTO lists (name, variant, time_control, opening_book, games_per_matchup, batch_size)
       VALUES ('test', 'standard', '1+0', '/book.epd', 20, 10)`,
    ).run();
    db.prepare("INSERT INTO matchups (list_id, engine_a_version_id, engine_b_version_id, status) VALUES (1, 1, 2, 'IN_PROGRESS')").run();
    db.prepare("INSERT INTO batches (matchup_id, batch_number, status) VALUES (1, 1, 'COMPLETE')").run();
    db.prepare("INSERT INTO batches (matchup_id, batch_number, status, pgn_path) VALUES (1, 2, 'RUNNING', '/tmp/partial.pgn')").run();
  });

  afterEach(() => {
    closeDb();
  });

  it("should reset RUNNING batches to PENDING and clear their pgn_path", () => {
    const recovered = recoverCrashedBatches(db);

    expect(recovered).toBe(1);

    const batch = db.prepare("SELECT * FROM batches WHERE batch_number = 2").get() as any;
    expect(batch.status).toBe("PENDING");
    expect(batch.pgn_path).toBeNull();
  });

  it("should leave matchup status unchanged (only batches are recovered)", () => {
    recoverCrashedBatches(db);

    const matchup = db.prepare("SELECT * FROM matchups WHERE id = 1").get() as any;
    // Matchup stays IN_PROGRESS — recovery only affects batch status, not matchup status
    expect(matchup.status).toBe("IN_PROGRESS");
  });

  it("should do nothing if no RUNNING batches exist", () => {
    db.prepare("UPDATE batches SET status = 'COMPLETE' WHERE batch_number = 2").run();
    const recovered = recoverCrashedBatches(db);
    expect(recovered).toBe(0);
  });
});
