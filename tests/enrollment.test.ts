import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { getDb, initSchema, closeDb } from "../src/db.js";
import { addEngine, addVersion } from "../src/engine.js";
import { createList } from "../src/list.js";
import {
  enrollEngine,
  dropEngine,
  getEnrollment,
  getActiveEnrollments,
} from "../src/enrollment.js";

describe("enrollment", () => {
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
  });

  afterEach(() => {
    closeDb();
  });

  it("should enroll an engine at its latest version", () => {
    const enrollment = enrollEngine(db, "stockfish", "bullet");
    expect(enrollment.engine_id).toBeDefined();
    expect(enrollment.version_id).toBeDefined();
  });

  it("should enroll an engine at a specific version", () => {
    addVersion(db, "stockfish", "/usr/bin/sf18", "18");
    const enrollment = enrollEngine(db, "stockfish", "bullet", "17");

    const version = db.prepare("SELECT * FROM engine_versions WHERE id = ?").get(enrollment.version_id) as any;
    expect(version.label).toBe("17");
  });

  it("should be a no-op if already enrolled at the same version", () => {
    enrollEngine(db, "stockfish", "bullet");
    const enrollment2 = enrollEngine(db, "stockfish", "bullet");
    // Returns existing enrollment
    expect(enrollment2).toBeDefined();
  });

  it("should return 'version_changed' when re-enrolling at a different version", () => {
    enrollEngine(db, "stockfish", "bullet");
    addVersion(db, "stockfish", "/usr/bin/sf18", "18");

    const result = enrollEngine(db, "stockfish", "bullet", "18");
    expect(result.version_changed).toBe(true);
  });

  it("should drop an engine from a list", () => {
    enrollEngine(db, "stockfish", "bullet");
    dropEngine(db, "stockfish", "bullet");

    const enrollments = getActiveEnrollments(db, "bullet");
    expect(enrollments).toHaveLength(0);
  });

  it("should throw when dropping a non-enrolled engine", () => {
    expect(() => dropEngine(db, "stockfish", "bullet")).toThrow();
  });
});
