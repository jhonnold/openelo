import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { getDb, initSchema, closeDb } from "../src/db.js";
import { addEngine, addVersion } from "../src/engine.js";
import { createList } from "../src/list.js";
import { enrollEngine, performVersionReplacement, performDrop } from "../src/enrollment.js";
import { scheduleMatchups, getMatchupsForList } from "../src/scheduler.js";

describe("integration: version replacement", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = getDb(":memory:");
    initSchema(db);
    addEngine(db, "stockfish", "/usr/bin/sf17", "17");
    addEngine(db, "lc0", "/usr/bin/lc0", "0.30");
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
    enrollEngine(db, "stockfish", "bullet");
    enrollEngine(db, "lc0", "bullet");
    scheduleMatchups(db, "bullet");
  });

  afterEach(() => {
    closeDb();
  });

  it("should supersede old matchups and schedule new ones on version replacement", () => {
    // Complete all matchups first (simulate)
    db.prepare("UPDATE matchups SET status = 'COMPLETE'").run();
    db.prepare("UPDATE batches SET status = 'COMPLETE'").run();

    // Add new version
    addVersion(db, "stockfish", "/usr/bin/sf18", "18");
    performVersionReplacement(db, "stockfish", "bullet", "18");
    scheduleMatchups(db, "bullet");

    const allMatchups = getMatchupsForList(db, "bullet", true);
    const superseded = allMatchups.filter((m) => m.status === "SUPERSEDED");
    const active = allMatchups.filter((m) => m.status !== "SUPERSEDED");

    expect(superseded.length).toBe(1); // Old sf17 vs lc0
    expect(active.length).toBe(1); // New sf18 vs lc0
  });

  it("should supersede matchups on drop", () => {
    db.prepare("UPDATE matchups SET status = 'COMPLETE'").run();
    db.prepare("UPDATE batches SET status = 'COMPLETE'").run();

    performDrop(db, "stockfish", "bullet");

    const allMatchups = getMatchupsForList(db, "bullet", true);
    const superseded = allMatchups.filter((m) => m.status === "SUPERSEDED");
    expect(superseded.length).toBe(1);

    // Enrollment should be removed
    const enrollments = db.prepare("SELECT * FROM enrollments WHERE list_id = 1").all();
    expect(enrollments).toHaveLength(1); // Only lc0 remains
  });

  it("should eagerly schedule matchups on enrollment", () => {
    // Start fresh — use a separate list
    createList(db, {
      name: "blitz",
      variant: "standard",
      time_control: "3+0.02",
      opening_book: "/books/x.epd",
      common_uci: null,
      adjudication: null,
      games_per_matchup: 100,
      batch_size: 10,
    });
    enrollEngine(db, "stockfish", "blitz");
    enrollEngine(db, "lc0", "blitz");

    // Simulate what cli.ts now does after enroll
    const { matchupsCreated } = scheduleMatchups(db, "blitz");

    expect(matchupsCreated).toBe(1);
    const matchups = getMatchupsForList(db, "blitz");
    expect(matchups).toHaveLength(1);
    expect(matchups[0].status).toBe("PENDING");
  });

  it("should eagerly schedule new matchups after version replacement", () => {
    // bullet list already has sf17 vs lc0 from beforeEach
    db.prepare("UPDATE matchups SET status = 'COMPLETE'").run();
    db.prepare("UPDATE batches SET status = 'COMPLETE'").run();

    addVersion(db, "stockfish", "/usr/bin/sf18", "18");
    performVersionReplacement(db, "stockfish", "bullet", "18");

    // Simulate what cli.ts now does after version replacement
    const { matchupsCreated } = scheduleMatchups(db, "bullet");

    expect(matchupsCreated).toBe(1); // sf18 vs lc0
    const active = getMatchupsForList(db, "bullet").filter((m) => m.status === "PENDING");
    expect(active).toHaveLength(1);
  });
});
