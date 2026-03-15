import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { getDb, initSchema, closeDb } from "../src/db.js";
import {
  createList,
  getList,
  getActiveLists,
  softDeleteList,
  getListEnrollments,
} from "../src/list.js";
import type { Variant, AdjudicationSettings } from "../src/types.js";

describe("list", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = getDb(":memory:");
    initSchema(db);
  });

  afterEach(() => {
    closeDb();
  });

  it("should create a rating list", () => {
    const list = createList(db, {
      name: "bullet",
      variant: "standard",
      time_control: "1+0.01",
      opening_book: "/books/bullet.epd",
      common_uci: { Threads: "1", Hash: "64" },
      adjudication: { draw: { move_number: 40, move_count: 8, score: 10 } },
      games_per_matchup: 1000,
      batch_size: 10,
    });

    expect(list.name).toBe("bullet");
    expect(list.variant).toBe("standard");
    expect(list.games_per_matchup).toBe(1000);
    expect(list.batch_size).toBe(10);
  });

  it("should reject games_per_matchup not divisible by batch_size", () => {
    expect(() =>
      createList(db, {
        name: "bad",
        variant: "standard",
        time_control: "1+0.01",
        opening_book: "/books/x.epd",
        common_uci: null,
        adjudication: null,
        games_per_matchup: 1000,
        batch_size: 7,
      }),
    ).toThrow("games_per_matchup (1000) must be evenly divisible by batch_size (7)");
  });

  it("should reject odd batch_size", () => {
    expect(() =>
      createList(db, {
        name: "bad2",
        variant: "standard",
        time_control: "1+0.01",
        opening_book: "/books/x.epd",
        common_uci: null,
        adjudication: null,
        games_per_matchup: 100,
        batch_size: 5,
      }),
    ).toThrow("batch_size (5) must be even");
  });

  it("should reject duplicate list names", () => {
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

    expect(() =>
      createList(db, {
        name: "bullet",
        variant: "standard",
        time_control: "1+0.01",
        opening_book: "/books/x.epd",
        common_uci: null,
        adjudication: null,
        games_per_matchup: 100,
        batch_size: 10,
      }),
    ).toThrow();
  });

  it("should soft-delete a list", () => {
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

    softDeleteList(db, "bullet");
    const lists = getActiveLists(db);
    expect(lists).toHaveLength(0);

    // Still retrievable directly
    const list = getList(db, "bullet");
    expect(list.deleted_at).not.toBeNull();
  });
});
