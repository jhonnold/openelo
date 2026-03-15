import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import os from "os";
import Database from "better-sqlite3";
import { getDb, initSchema, closeDb } from "../src/db.js";
import { buildFastchessArgs, computeConcurrency } from "../src/executor.js";
import type { RatingList, EngineVersion, AdjudicationSettings } from "../src/types.js";

describe("executor", () => {
  describe("buildFastchessArgs", () => {
    it("should build basic fastchess arguments", () => {
      const list: RatingList = {
        id: 1,
        name: "bullet",
        variant: "standard",
        time_control: "1+0.01",
        opening_book: "/books/noob.epd",
        common_uci: { Threads: "1", Hash: "64" },
        adjudication: null,
        games_per_matchup: 100,
        batch_size: 10,
        deleted_at: null,
        created_at: "",
      };

      const engineA = {
        id: 1,
        engine_id: 1,
        label: "17",
        binary_path: "/usr/bin/sf17",
        created_at: "",
        engine_name: "stockfish",
        engine_uci: { SyzygyPath: "/tb" } as Record<string, string> | null,
      };

      const engineB = {
        id: 2,
        engine_id: 2,
        label: "0.30",
        binary_path: "/usr/bin/lc0",
        created_at: "",
        engine_name: "lc0",
        engine_uci: null as Record<string, string> | null,
      };

      const concurrency = computeConcurrency(list.common_uci ?? {});
      const args = buildFastchessArgs(list, engineA, engineB, "/tmp/out.pgn", concurrency);

      expect(args).toContain("-engine");
      expect(args).toContain(`cmd=/usr/bin/sf17`);
      expect(args).toContain(`name=stockfish-17`);
      expect(args).toContain(`cmd=/usr/bin/lc0`);
      expect(args).toContain(`name=lc0-0.30`);
      expect(args).toContain("-each");
      expect(args).toContain(`tc=1+0.01`);
      expect(args).toContain("-rounds");
      // batch_size=10, 2 games per round (color swap via -repeat), so 5 rounds
      expect(args).toContain("5");
      expect(args).toContain("-repeat");
      expect(args).toContain("-pgnout");
      expect(args).toContain(`file=/tmp/out.pgn`);
      expect(args).toContain("-openings");
      expect(args).toContain(`file=/books/noob.epd`);

      // Concurrency: (availableParallelism - 1) / Threads
      const expectedConcurrency = Math.max(1, Math.floor((os.availableParallelism() - 1) / 1));
      expect(args).toContain("-concurrency");
      expect(args).toContain(String(expectedConcurrency));
    });

    it("should scale concurrency by Threads UCI option", () => {
      const list: RatingList = {
        id: 1,
        name: "bullet",
        variant: "standard",
        time_control: "1+0.01",
        opening_book: "/books/noob.epd",
        common_uci: { Threads: "4", Hash: "256" },
        adjudication: null,
        games_per_matchup: 100,
        batch_size: 10,
        deleted_at: null,
        created_at: "",
      };

      const engineA = {
        id: 1, engine_id: 1, label: "17", binary_path: "/sf", created_at: "",
        engine_name: "sf", engine_uci: null as Record<string, string> | null,
      };
      const engineB = {
        id: 2, engine_id: 2, label: "1", binary_path: "/lc0", created_at: "",
        engine_name: "lc0", engine_uci: null as Record<string, string> | null,
      };

      const concurrency = computeConcurrency(list.common_uci ?? {});
      const args = buildFastchessArgs(list, engineA, engineB, "/tmp/out.pgn", concurrency);
      const concurrencyIdx = args.indexOf("-concurrency");
      expect(concurrencyIdx).toBeGreaterThan(-1);
      const concurrencyVal = parseInt(args[concurrencyIdx + 1], 10);
      const expectedConcurrency = Math.max(1, Math.floor((os.availableParallelism() - 1) / 4));
      expect(concurrencyVal).toBe(expectedConcurrency);
    });

    it("should apply adjudication settings", () => {
      const list: RatingList = {
        id: 1,
        name: "bullet",
        variant: "standard",
        time_control: "1+0.01",
        opening_book: "/books/x.epd",
        common_uci: null,
        adjudication: {
          draw: { move_number: 40, move_count: 8, score: 10 },
          resign: { move_count: 3, score: 700 },
        },
        games_per_matchup: 100,
        batch_size: 10,
        deleted_at: null,
        created_at: "",
      };

      const engineA = {
        id: 1, engine_id: 1, label: "17", binary_path: "/sf", created_at: "",
        engine_name: "sf", engine_uci: null as Record<string, string> | null,
      };
      const engineB = {
        id: 2, engine_id: 2, label: "1", binary_path: "/lc0", created_at: "",
        engine_name: "lc0", engine_uci: null as Record<string, string> | null,
      };

      const concurrency = computeConcurrency(list.common_uci ?? {});
      const args = buildFastchessArgs(list, engineA, engineB, "/tmp/out.pgn", concurrency);
      const argsStr = args.join(" ");

      expect(argsStr).toContain("-draw");
      expect(argsStr).toContain("movenumber=40");
      expect(argsStr).toContain("movecount=8");
      expect(argsStr).toContain("score=10");
      expect(argsStr).toContain("-resign");
      expect(argsStr).toContain("movecount=3");
      expect(argsStr).toContain("score=700");
    });

    it("should handle chess960 variant", () => {
      const list: RatingList = {
        id: 1,
        name: "frc",
        variant: "chess960",
        time_control: "3+0.03",
        opening_book: "/books/frc.epd",
        common_uci: null,
        adjudication: null,
        games_per_matchup: 100,
        batch_size: 10,
        deleted_at: null,
        created_at: "",
      };

      const engineA = {
        id: 1, engine_id: 1, label: "17", binary_path: "/sf", created_at: "",
        engine_name: "sf", engine_uci: null as Record<string, string> | null,
      };
      const engineB = {
        id: 2, engine_id: 2, label: "1", binary_path: "/lc0", created_at: "",
        engine_name: "lc0", engine_uci: null as Record<string, string> | null,
      };

      const concurrency = computeConcurrency(list.common_uci ?? {});
      const args = buildFastchessArgs(list, engineA, engineB, "/tmp/out.pgn", concurrency);
      expect(args).toContain("-variant");
      expect(args).toContain("fischerandom");
    });
  });

  describe("computeConcurrency", () => {
    it("should compute concurrency from Threads option", () => {
      const result = computeConcurrency({ Threads: "4", Hash: "256" });
      const expected = Math.max(1, Math.floor((os.availableParallelism() - 1) / 4));
      expect(result).toBe(expected);
    });

    it("should default to 1 thread when Threads not specified", () => {
      const result = computeConcurrency({});
      const expected = Math.max(1, Math.floor((os.availableParallelism() - 1) / 1));
      expect(result).toBe(expected);
    });

    it("should return at least 1", () => {
      const result = computeConcurrency({ Threads: "9999" });
      expect(result).toBeGreaterThanOrEqual(1);
    });

    it("should use custom availableThreads when provided", () => {
      const result = computeConcurrency({ Threads: "4" }, 16);
      // floor(16 / 4) = 4
      expect(result).toBe(4);
    });

    it("should floor to 1 when availableThreads is very low", () => {
      const result = computeConcurrency({ Threads: "4" }, 2);
      // floor(2 / 4) = floor(0.5) = 0 → clamped to 1
      expect(result).toBe(1);
    });
  });
});
