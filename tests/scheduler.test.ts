import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { getDb, initSchema, closeDb } from "../src/db.js";
import { addEngine } from "../src/engine.js";
import { createList } from "../src/list.js";
import { enrollEngine } from "../src/enrollment.js";
import { scheduleMatchups, getPendingBatches, getMatchupsForList } from "../src/scheduler.js";
import type { Matchup, Batch } from "../src/types.js";

describe("scheduler", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = getDb(":memory:");
    initSchema(db);
    addEngine(db, "stockfish", "/usr/bin/sf17", "17");
    addEngine(db, "lc0", "/usr/bin/lc0", "0.30");
    addEngine(db, "ethereal", "/usr/bin/ethereal", "14");
    createList(db, {
      name: "bullet",
      variant: "standard",
      time_control: "1+0.01",
      opening_book: "/books/x.epd",
      common_uci: null,
      adjudication: null,
      games_per_matchup: 100,
      batch_size: 10,
    });
  });

  afterEach(() => {
    closeDb();
  });

  it("should generate matchups for a round-robin of 3 engines", () => {
    enrollEngine(db, "stockfish", "bullet");
    enrollEngine(db, "lc0", "bullet");
    enrollEngine(db, "ethereal", "bullet");

    const { matchupsCreated } = scheduleMatchups(db, "bullet");

    // 3 engines = 3 matchups (A-B, A-C, B-C)
    expect(matchupsCreated).toBe(3);

    const matchups = getMatchupsForList(db, "bullet");
    expect(matchups).toHaveLength(3);
  });

  it("should generate correct number of batches per matchup", () => {
    enrollEngine(db, "stockfish", "bullet");
    enrollEngine(db, "lc0", "bullet");

    scheduleMatchups(db, "bullet");

    // 100 games / 10 batch_size = 10 batches
    const batches = getPendingBatches(db, "bullet");
    expect(batches).toHaveLength(10);
  });

  it("should not create duplicate matchups on re-schedule", () => {
    enrollEngine(db, "stockfish", "bullet");
    enrollEngine(db, "lc0", "bullet");

    scheduleMatchups(db, "bullet");
    const { matchupsCreated } = scheduleMatchups(db, "bullet");

    expect(matchupsCreated).toBe(0);
    const matchups = getMatchupsForList(db, "bullet");
    expect(matchups).toHaveLength(1);
  });

  it("should add new matchups when a new engine is enrolled", () => {
    enrollEngine(db, "stockfish", "bullet");
    enrollEngine(db, "lc0", "bullet");
    scheduleMatchups(db, "bullet");

    enrollEngine(db, "ethereal", "bullet");
    const { matchupsCreated } = scheduleMatchups(db, "bullet");

    // 2 new matchups: ethereal-stockfish, ethereal-lc0
    expect(matchupsCreated).toBe(2);
    const matchups = getMatchupsForList(db, "bullet");
    expect(matchups).toHaveLength(3);
  });
});
