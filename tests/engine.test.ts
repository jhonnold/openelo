import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { getDb, initSchema, closeDb } from "../src/db.js";
import {
  addEngine,
  addVersion,
  listEngines,
  getEngine,
  getVersions,
  getLatestVersion,
  getVersion,
  removeEngine,
  isEngineEnrolled,
} from "../src/engine.js";

describe("engine", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = getDb(":memory:");
    initSchema(db);
  });

  afterEach(() => {
    closeDb();
  });

  it("should add a new engine with its first version", () => {
    const engine = addEngine(db, "stockfish", "/usr/bin/sf17", "17");
    expect(engine.name).toBe("stockfish");

    const versions = getVersions(db, "stockfish");
    expect(versions).toHaveLength(1);
    expect(versions[0].label).toBe("17");
    expect(versions[0].binary_path).toBe("/usr/bin/sf17");
  });

  it("should add a second version to existing engine", () => {
    addEngine(db, "stockfish", "/usr/bin/sf17", "17");
    addVersion(db, "stockfish", "/usr/bin/sf18", "18");

    const versions = getVersions(db, "stockfish");
    expect(versions).toHaveLength(2);
  });

  it("should reject duplicate version labels", () => {
    addEngine(db, "stockfish", "/usr/bin/sf17", "17");
    expect(() => addVersion(db, "stockfish", "/usr/bin/sf17b", "17")).toThrow();
  });

  it("should list all engines", () => {
    addEngine(db, "stockfish", "/usr/bin/sf", "17");
    addEngine(db, "lc0", "/usr/bin/lc0", "0.30");

    const engines = listEngines(db);
    expect(engines).toHaveLength(2);
    expect(engines.map((e) => e.name).sort()).toEqual(["lc0", "stockfish"]);
  });

  it("should get latest version", () => {
    addEngine(db, "stockfish", "/usr/bin/sf17", "17");
    addVersion(db, "stockfish", "/usr/bin/sf18", "18");

    const latest = getLatestVersion(db, "stockfish");
    expect(latest!.label).toBe("18");
  });

  it("should remove an engine with no enrollments", () => {
    addEngine(db, "stockfish", "/usr/bin/sf17", "17");
    removeEngine(db, "stockfish");

    const engines = listEngines(db);
    expect(engines).toHaveLength(0);
  });

  it("should throw when getting a non-existent engine", () => {
    expect(() => getEngine(db, "nonexistent")).toThrow();
  });
});
