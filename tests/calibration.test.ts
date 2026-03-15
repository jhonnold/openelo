import { describe, it, expect, vi } from "vitest";
import { scaleTc, measureNps, calibrateTcScaling } from "../src/calibration.js";
import type { EngineInfo } from "../src/executor.js";

describe("calibration", () => {
  describe("scaleTc", () => {
    it("should scale time and increment", () => {
      expect(scaleTc("60+0.60", 1.5)).toBe("90.00+0.90");
    });

    it("should scale time-only TC (no increment)", () => {
      expect(scaleTc("300", 2.0)).toBe("600.00");
    });

    it("should handle factor of 1.0 (no change)", () => {
      expect(scaleTc("10+0.1", 1.0)).toBe("10.00+0.10");
    });

    it("should handle small TCs", () => {
      expect(scaleTc("1+0.01", 1.47)).toBe("1.47+0.01");
    });
  });

  describe("measureNps", () => {
    it("should parse NPS from a real engine (stockfish)", async () => {
      const nps = await measureNps("stockfish", "1", "16", 15000);
      expect(nps).not.toBeNull();
      expect(nps).toBeGreaterThan(0);
    }, 20000);

    it("should return null for non-existent binary", async () => {
      const nps = await measureNps("/nonexistent/engine", "1", "16", 2000);
      expect(nps).toBeNull();
    }, 5000);

    it("should return null on timeout", async () => {
      // Use 'cat' as a fake engine that reads stdin forever and never produces UCI output
      const nps = await measureNps("cat", "1", "16", 500);
      expect(nps).toBeNull();
    }, 5000);
  });
});

function makeEngine(overrides: Partial<EngineInfo> = {}): EngineInfo {
  return {
    id: 1,
    engine_id: 1,
    label: "v1",
    binary_path: "/usr/bin/engine",
    created_at: "",
    engine_name: "testengine",
    engine_uci: null,
    ...overrides,
  };
}

describe("calibrateTcScaling", () => {
  it("should return 1.0 when concurrency <= 1", async () => {
    const engineA = makeEngine({ binary_path: "/a" });
    const engineB = makeEngine({ binary_path: "/b" });
    const factor = await calibrateTcScaling(engineA, engineB, 1, null);
    expect(factor).toBe(1.0);
  });

  it("should compute average of per-engine scaling factors", async () => {
    const engineA = makeEngine({ binary_path: "/a", engine_name: "a" });
    const engineB = makeEngine({ binary_path: "/b", engine_name: "b" });

    // concurrency=2, so call pattern per engine: 1 single + 2 concurrent = 3 calls
    // engineA: single=1000000, concurrent=[500000, 500000] → factorA = 2.0
    // engineB: single=800000, concurrent=[640000, 640000] → factorB = 1.25
    let callCount = 0;
    const mockMeasure = async (_bin: string, _t: string, _h: string) => {
      callCount++;
      const values = [1000000, 500000, 500000, 800000, 640000, 640000];
      return values[callCount - 1] ?? null;
    };

    const factor = await calibrateTcScaling(engineA, engineB, 2, null, mockMeasure);
    // avg = (2.0 + 1.25) / 2 = 1.625
    expect(factor).toBeCloseTo(1.625, 2);
  });

  it("should floor at 1.0 when concurrent is equal or faster", async () => {
    const engineA = makeEngine({ binary_path: "/a" });
    const engineB = makeEngine({ binary_path: "/b" });

    // Same NPS everywhere → ratio 1.0 for both
    const mockMeasure = async () => 1000000;
    const factor = await calibrateTcScaling(engineA, engineB, 2, null, mockMeasure);
    expect(factor).toBe(1.0);
  });

  it("should use factor 1.0 for engine when single measureNps returns null", async () => {
    const engineA = makeEngine({ binary_path: "/a", engine_name: "a" });
    const engineB = makeEngine({ binary_path: "/b", engine_name: "b" });

    let callCount = 0;
    const mockMeasure = async (bin: string) => {
      callCount++;
      if (bin === "/a") return null;
      // engineB calls start at call 2 (after engineA's single null)
      const bValues = [1000000, 666666, 666666];
      const idx = callCount - 2;
      return bValues[idx] ?? null;
    };

    const factor = await calibrateTcScaling(engineA, engineB, 2, null, mockMeasure);
    // factorA = 1.0 (failed), factorB = 1.5, avg = 1.25
    expect(factor).toBeCloseTo(1.25, 2);
  });

  it("should use merged UCI options for Threads and Hash", async () => {
    const engineA = makeEngine({
      binary_path: "/a",
      engine_name: "a",
      engine_uci: { Threads: "2" },
    });
    const engineB = makeEngine({
      binary_path: "/b",
      engine_name: "b",
      engine_uci: null,
    });

    const capturedArgs: Array<{ threads: string; hash: string }> = [];
    const mockMeasure = async (_bin: string, threads: string, hash: string) => {
      capturedArgs.push({ threads, hash });
      return 1000000;
    };

    // common_uci overrides engine_uci, sets Hash
    await calibrateTcScaling(engineA, engineB, 2, { Hash: "128", Threads: "4" }, mockMeasure);

    // engineA: engine has Threads=2, common has Threads=4 → common wins = 4, Hash=128
    // engineB: engine has null, common has Threads=4, Hash=128
    // All calls should use Threads=4, Hash=128
    for (const args of capturedArgs) {
      expect(args.threads).toBe("4");
      expect(args.hash).toBe("128");
    }
  });
});
