# TC Scaling Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Scale time controls when running fastchess under high concurrency to compensate for CPU frequency degradation.

**Architecture:** New `calibration.ts` module handles NPS measurement and TC scaling. The executor computes concurrency once, passes it to both calibration and arg building. `buildFastchessArgs` becomes a pure function accepting concurrency and optional TC override.

**Tech Stack:** TypeScript, Node.js child_process spawn, vitest for testing

---

### Task 1: Implement `scaleTc`

**Files:**
- Create: `src/calibration.ts`
- Create: `tests/calibration.test.ts`

**Step 1: Write failing tests for `scaleTc`**

```typescript
// tests/calibration.test.ts
import { describe, it, expect } from "vitest";
import { scaleTc } from "../src/calibration.js";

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
});
```

**Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/calibration.test.ts`
Expected: FAIL — `scaleTc` not found

**Step 3: Implement `scaleTc`**

```typescript
// src/calibration.ts
export function scaleTc(tc: string, factor: number): string {
  const parts = tc.split("+");
  const scaled = parts.map((p) => (parseFloat(p) * factor).toFixed(2));
  return scaled.join("+");
}
```

**Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/calibration.test.ts`
Expected: PASS

**Step 5: Commit**

```bash
git add src/calibration.ts tests/calibration.test.ts
git commit -m "feat: add scaleTc utility for time control scaling"
```

---

### Task 2: Extract `computeConcurrency` from executor

**Files:**
- Modify: `src/executor.ts:49-53` (extract concurrency logic)
- Modify: `tests/executor.test.ts` (update tests)

**Step 1: Write failing test for `computeConcurrency`**

Add to `tests/executor.test.ts`:

```typescript
import { buildFastchessArgs, computeConcurrency } from "../src/executor.js";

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
    // Even with absurdly high thread count
    const result = computeConcurrency({ Threads: "9999" });
    expect(result).toBeGreaterThanOrEqual(1);
  });
});
```

**Step 2: Run tests to verify new tests fail**

Run: `npx vitest run tests/executor.test.ts`
Expected: FAIL — `computeConcurrency` not exported

**Step 3: Extract `computeConcurrency` and update `buildFastchessArgs`**

In `src/executor.ts`, add the exported function:

```typescript
export function computeConcurrency(uciOptions: Record<string, string>): number {
  const threadsPerEngine = Math.max(1, parseInt(uciOptions["Threads"] ?? "1", 10) || 1);
  return Math.max(1, Math.floor((os.availableParallelism() - 1) / threadsPerEngine));
}
```

Update `buildFastchessArgs` signature to accept `concurrency` and optional `tcOverride`:

```typescript
export function buildFastchessArgs(
  list: RatingList,
  engineA: EngineInfo,
  engineB: EngineInfo,
  pgnOutPath: string,
  concurrency: number,
  tcOverride?: string,
): string[] {
```

Remove the inline concurrency computation (lines 49-53). Replace with the `concurrency` parameter. Replace `tc=${list.time_control}` with `tc=${tcOverride ?? list.time_control}`.

**Step 4: Update existing tests to pass concurrency parameter**

Every existing `buildFastchessArgs` call in `tests/executor.test.ts` needs to pass the concurrency value. Compute it inline from the list's UCI options:

```typescript
// For the "basic args" test (Threads: "1"):
const concurrency = computeConcurrency(list.common_uci ?? {});
const args = buildFastchessArgs(list, engineA, engineB, "/tmp/out.pgn", concurrency);
```

Apply the same pattern to all four existing test cases.

**Step 5: Run all tests to verify they pass**

Run: `npx vitest run tests/executor.test.ts`
Expected: PASS (all existing + new tests)

**Step 6: Commit**

```bash
git add src/executor.ts tests/executor.test.ts
git commit -m "refactor: extract computeConcurrency from buildFastchessArgs"
```

---

### Task 3: Implement `measureNps`

**Files:**
- Modify: `src/calibration.ts`
- Modify: `tests/calibration.test.ts`

**Step 1: Write failing tests for `measureNps`**

These tests mock `child_process.spawn` to simulate UCI engine responses.

Add to `tests/calibration.test.ts`:

```typescript
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { scaleTc, measureNps } from "../src/calibration.js";
import { EventEmitter } from "events";
import { Readable, Writable } from "stream";

function createMockEngine(responses: string[]) {
  const stdout = new Readable({ read() {} });
  const stdin = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  const proc = Object.assign(new EventEmitter(), {
    stdout,
    stderr: new Readable({ read() {} }),
    stdin,
    pid: 1234,
    kill: vi.fn(),
  });

  // Push responses async so measureNps can set up listeners
  setTimeout(() => {
    for (const line of responses) {
      stdout.push(line + "\n");
    }
  }, 10);

  return proc;
}

describe("measureNps", () => {
  let spawnMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    spawnMock = vi.fn();
    vi.doMock("child_process", () => ({ spawn: spawnMock }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("should parse NPS from engine output", async () => {
    const { measureNps: measure } = await import("../src/calibration.js");
    const mockProc = createMockEngine([
      "uciok",
      "readyok",
      "info depth 10 seldepth 14 score cp 30 nps 500000 nodes 100000",
      "info depth 16 seldepth 20 score cp 25 nps 1350000 nodes 5000000",
      "bestmove e2e4",
    ]);
    spawnMock.mockReturnValue(mockProc);

    const nps = await measure("/usr/bin/engine", "1", "64");
    expect(nps).toBe(1350000);
  });

  it("should return null on timeout", async () => {
    const { measureNps: measure } = await import("../src/calibration.js");
    const stdout = new Readable({ read() {} });
    const stdin = new Writable({ write(_c, _e, cb) { cb(); } });
    const mockProc = Object.assign(new EventEmitter(), {
      stdout,
      stderr: new Readable({ read() {} }),
      stdin,
      pid: 1234,
      kill: vi.fn(),
    });
    spawnMock.mockReturnValue(mockProc);

    // Engine never responds — will timeout
    const nps = await measure("/usr/bin/engine", "1", "64", 100); // 100ms timeout for test
    expect(nps).toBeNull();
    expect(mockProc.kill).toHaveBeenCalled();
  });

  it("should return null if engine exits before producing NPS", async () => {
    const { measureNps: measure } = await import("../src/calibration.js");
    const stdout = new Readable({ read() {} });
    const stdin = new Writable({ write(_c, _e, cb) { cb(); } });
    const mockProc = Object.assign(new EventEmitter(), {
      stdout,
      stderr: new Readable({ read() {} }),
      stdin,
      pid: 1234,
      kill: vi.fn(),
    });
    spawnMock.mockReturnValue(mockProc);

    setTimeout(() => {
      stdout.push("uciok\n");
      mockProc.emit("close", 1);
    }, 10);

    const nps = await measure("/usr/bin/engine", "1", "64");
    expect(nps).toBeNull();
  });
});
```

**Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/calibration.test.ts`
Expected: FAIL — `measureNps` not exported

**Step 3: Implement `measureNps`**

Add to `src/calibration.ts`:

```typescript
import { spawn } from "child_process";

const BENCH_DEPTH = 16;

export function measureNps(
  binaryPath: string,
  threads: string,
  hash: string,
  timeoutMs: number = 30000,
): Promise<number | null> {
  return new Promise((resolve) => {
    let resolved = false;
    let lastNps: number | null = null;

    const proc = spawn(binaryPath, [], { stdio: ["pipe", "pipe", "ignore"] });

    const timer = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        proc.kill();
        resolve(null);
      }
    }, timeoutMs);

    const finish = (nps: number | null) => {
      if (!resolved) {
        resolved = true;
        clearTimeout(timer);
        resolve(nps);
      }
    };

    let buffer = "";

    proc.stdout.on("data", (data: Buffer) => {
      buffer += data.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop()!;

      for (const line of lines) {
        if (line === "uciok") {
          proc.stdin.write(`setoption name Threads value ${threads}\n`);
          proc.stdin.write(`setoption name Hash value ${hash}\n`);
          proc.stdin.write("isready\n");
        } else if (line === "readyok") {
          proc.stdin.write("position startpos\n");
          proc.stdin.write(`go depth ${BENCH_DEPTH}\n`);
        } else {
          const match = line.match(/info depth (\d+) seldepth.*nps (\d+)/);
          if (match && parseInt(match[1]) === BENCH_DEPTH) {
            lastNps = parseInt(match[2]);
          }
        }

        if (line.startsWith("bestmove")) {
          proc.stdin.write("quit\n");
          finish(lastNps);
        }
      }
    });

    proc.on("close", () => {
      finish(null);
    });

    proc.on("error", () => {
      finish(null);
    });

    proc.stdin.write("uci\n");
  });
}
```

**Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/calibration.test.ts`
Expected: PASS

Note: The mock-based tests may need adjustment depending on how `vi.doMock` interacts with ESM. If mocking `child_process` proves difficult, restructure `measureNps` to accept a `spawnFn` parameter for testability, defaulting to `spawn` from `child_process`.

**Step 5: Commit**

```bash
git add src/calibration.ts tests/calibration.test.ts
git commit -m "feat: add measureNps for UCI engine NPS benchmarking"
```

---

### Task 4: Implement `calibrateTcScaling`

**Files:**
- Modify: `src/calibration.ts`
- Modify: `tests/calibration.test.ts`

Note: `calibrateTcScaling` uses `EngineInfo` from `src/executor.ts` and `mergeUciOptions` logic. Import `EngineInfo` from executor. For merging UCI options, either import the merge function or duplicate the simple one-liner.

**Step 1: Write failing tests for `calibrateTcScaling`**

These tests mock `measureNps` to avoid spawning real processes.

Add to `tests/calibration.test.ts`:

```typescript
import { scaleTc, calibrateTcScaling } from "../src/calibration.js";
import type { EngineInfo } from "../src/executor.js";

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
    // Mock measureNps to return controlled values
    // engineA: single=1000000 concurrent=500000 → factorA=2.0
    // engineB: single=800000 concurrent=640000 → factorB=1.25
    // avg = (2.0 + 1.25) / 2 = 1.625
    const engineA = makeEngine({ binary_path: "/a", engine_name: "a" });
    const engineB = makeEngine({ binary_path: "/b", engine_name: "b" });

    // This test requires mocking measureNps — use vi.spyOn or dependency injection
    // Exact mocking approach depends on Task 3's final structure
    // Expected: factor ≈ 1.625
  });

  it("should floor at 1.0 when concurrent is faster than single", async () => {
    // If somehow concurrent NPS > single NPS, factor should be 1.0
    const engineA = makeEngine({ binary_path: "/a" });
    const engineB = makeEngine({ binary_path: "/b" });
    // Mock: singleA=1000, concurrentA=1100 → ratio 0.91 → floored to 1.0
    // Expected: factor = 1.0
  });

  it("should use factor 1.0 for an engine when measureNps returns null", async () => {
    // engineA fails → factorA=1.0, engineB succeeds with ratio 1.5
    // avg = (1.0 + 1.5) / 2 = 1.25
    const engineA = makeEngine({ binary_path: "/nonexistent" });
    const engineB = makeEngine({ binary_path: "/b" });
    // Expected: factor = 1.25
  });
});
```

Note: The exact mocking strategy depends on Task 3's final implementation. If `measureNps` is exported, use `vi.spyOn(calibrationModule, 'measureNps')`. If that proves difficult with ESM, add a `measureNpsFn` parameter to `calibrateTcScaling` for testability (defaulting to the real `measureNps`).

**Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/calibration.test.ts`
Expected: FAIL — `calibrateTcScaling` not exported

**Step 3: Implement `calibrateTcScaling`**

Add to `src/calibration.ts`:

```typescript
import type { EngineInfo } from "./executor.js";
import chalk from "chalk";

function mergeUciOptions(
  engineUci: Record<string, string> | null,
  commonUci: Record<string, string> | null,
): Record<string, string> {
  return { ...(engineUci ?? {}), ...(commonUci ?? {}) };
}

export async function calibrateTcScaling(
  engineA: EngineInfo,
  engineB: EngineInfo,
  concurrency: number,
  commonUci: Record<string, string> | null,
  measureFn: typeof measureNps = measureNps,
): Promise<number> {
  if (concurrency <= 1) return 1.0;

  const uciA = mergeUciOptions(engineA.engine_uci, commonUci);
  const uciB = mergeUciOptions(engineB.engine_uci, commonUci);
  const threadsA = uciA["Threads"] ?? "1";
  const hashA = uciA["Hash"] ?? "16";
  const threadsB = uciB["Threads"] ?? "1";
  const hashB = uciB["Hash"] ?? "16";

  const factorA = await measureEngineFactor(
    engineA.engine_name, engineA.binary_path, threadsA, hashA, concurrency, measureFn,
  );
  const factorB = await measureEngineFactor(
    engineB.engine_name, engineB.binary_path, threadsB, hashB, concurrency, measureFn,
  );

  const avgFactor = (factorA + factorB) / 2;
  const result = Math.max(1.0, avgFactor);

  console.log(
    `TC calibration: avg factor=${result.toFixed(2)}x`,
  );

  return result;
}

async function measureEngineFactor(
  name: string,
  binaryPath: string,
  threads: string,
  hash: string,
  concurrency: number,
  measureFn: typeof measureNps,
): Promise<number> {
  // Phase 1: single instance
  const singleNps = await measureFn(binaryPath, threads, hash);
  if (singleNps === null) {
    console.log(chalk.yellow(`Warning: TC calibration failed for ${name} (single), using factor 1.0`));
    return 1.0;
  }

  // Phase 2: concurrent instances
  const concurrentPromises = Array.from({ length: concurrency }, () =>
    measureFn(binaryPath, threads, hash),
  );
  const concurrentResults = await Promise.all(concurrentPromises);
  const validResults = concurrentResults.filter((n): n is number => n !== null);

  if (validResults.length === 0) {
    console.log(chalk.yellow(`Warning: TC calibration failed for ${name} (concurrent), using factor 1.0`));
    return 1.0;
  }

  const concurrentNps = validResults.reduce((a, b) => a + b, 0) / validResults.length;
  const factor = singleNps / concurrentNps;

  console.log(
    `  ${name}: single=${singleNps.toLocaleString()} concurrent=${Math.round(concurrentNps).toLocaleString()} (${factor.toFixed(2)}x)`,
  );

  return factor;
}
```

**Step 4: Complete the test implementations using `measureFn` injection**

```typescript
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

    let callCount = 0;
    const mockMeasure = async (_bin: string, _t: string, _h: string) => {
      callCount++;
      // Calls 1=singleA, 2..N+1=concurrentA, N+2=singleB, N+3..2N+2=concurrentB
      // For concurrency=2: calls 1=singleA(1M), 2-3=concA(500k each), 4=singleB(800k), 5-6=concB(640k each)
      const values = [1000000, 500000, 500000, 800000, 640000, 640000];
      return values[callCount - 1] ?? null;
    };

    const factor = await calibrateTcScaling(engineA, engineB, 2, null, mockMeasure);
    // factorA = 1M/500k = 2.0, factorB = 800k/640k = 1.25, avg = 1.625
    expect(factor).toBeCloseTo(1.625, 2);
  });

  it("should floor at 1.0", async () => {
    const engineA = makeEngine({ binary_path: "/a" });
    const engineB = makeEngine({ binary_path: "/b" });

    const mockMeasure = async () => 1000000; // same NPS everywhere → ratio 1.0
    const factor = await calibrateTcScaling(engineA, engineB, 2, null, mockMeasure);
    expect(factor).toBe(1.0);
  });

  it("should use factor 1.0 for engine when measureNps returns null", async () => {
    const engineA = makeEngine({ binary_path: "/a", engine_name: "a" });
    const engineB = makeEngine({ binary_path: "/b", engine_name: "b" });

    let callCount = 0;
    const mockMeasure = async (bin: string) => {
      callCount++;
      if (bin === "/a") return null; // engineA always fails
      // engineB: single=1000000, concurrent=666666 → factor 1.5
      const bValues = [1000000, 666666, 666666];
      // engineA calls: 1 (single, null), 2-3 (concurrent, null) = 3 calls
      // engineB calls: 4 (single), 5-6 (concurrent)
      const idx = callCount - 4;
      return idx >= 0 ? (bValues[idx] ?? null) : null;
    };

    const factor = await calibrateTcScaling(engineA, engineB, 2, null, mockMeasure);
    // factorA = 1.0 (failed), factorB = 1.5, avg = 1.25
    expect(factor).toBeCloseTo(1.25, 2);
  });
});
```

**Step 5: Run tests to verify they pass**

Run: `npx vitest run tests/calibration.test.ts`
Expected: PASS

**Step 6: Commit**

```bash
git add src/calibration.ts tests/calibration.test.ts
git commit -m "feat: add calibrateTcScaling for concurrency-aware TC adjustment"
```

---

### Task 5: Integrate calibration into `executeBatch`

**Files:**
- Modify: `src/executor.ts:142-177` (`executeBatch` function)

**Step 1: Update `executeBatch` to use calibration**

In `src/executor.ts`, add imports:

```typescript
import { calibrateTcScaling, scaleTc } from "./calibration.js";
```

Update `executeBatch`:

```typescript
export async function executeBatch(
  db: Database.Database,
  batch: Batch,
  wsBase?: string,
): Promise<boolean> {
  const matchup = getMatchup(db, batch.matchup_id);
  const list = getListById(db, matchup.list_id);
  const engineA = getEngineInfo(db, matchup.engine_a_version_id);
  const engineB = getEngineInfo(db, matchup.engine_b_version_id);

  const batchPgnPath = path.join(
    workspace.getListBatchesDir(list.name, wsBase),
    `${matchup.id}-batch-${String(batch.batch_number).padStart(3, "0")}.pgn`,
  );

  // Mark batch as RUNNING, matchup as IN_PROGRESS
  db.prepare("UPDATE batches SET status = 'RUNNING' WHERE id = ?").run(batch.id);
  if (matchup.status === "PENDING") {
    db.prepare("UPDATE matchups SET status = 'IN_PROGRESS' WHERE id = ?").run(matchup.id);
  }

  // Compute concurrency and calibrate TC
  const mergedUci = mergeUciOptions(engineA.engine_uci, mergeUciOptions(engineB.engine_uci, list.common_uci));
  const concurrency = computeConcurrency(mergedUci);
  const factor = await calibrateTcScaling(engineA, engineB, concurrency, list.common_uci);
  const tc = factor > 1.0 ? scaleTc(list.time_control, factor) : list.time_control;

  if (factor > 1.0) {
    console.log(`  TC scaled ${factor.toFixed(2)}x: ${list.time_control} → ${tc}`);
  }

  const args = buildFastchessArgs(list, engineA, engineB, batchPgnPath, concurrency, tc);
  const result = await runFastchess(args, workspace.getListBatchesDir(list.name, wsBase));

  if (result.success) {
    db.prepare("UPDATE batches SET status = 'COMPLETE', pgn_path = ? WHERE id = ?").run(batchPgnPath, batch.id);
    return true;
  } else {
    try {
      fs.unlinkSync(batchPgnPath);
    } catch {}
    db.prepare("UPDATE batches SET status = 'FAILED', pgn_path = NULL WHERE id = ?").run(batch.id);
    return false;
  }
}
```

**Step 2: Run the full test suite**

Run: `npx vitest run`
Expected: PASS — all existing tests still pass (executor tests were updated in Task 2, integration tests use the DB layer not fastchess directly)

**Step 3: Commit**

```bash
git add src/executor.ts
git commit -m "feat: integrate TC calibration into batch execution"
```

---

### Task 6: Manual smoke test

**Step 1: Build the project**

Run: `npm run build`
Expected: clean build, no TypeScript errors

**Step 2: Smoke test with real stockfish (if available)**

Run: `npx tsx src/index.ts status` or set up a test list with two stockfish binaries and confirm the TC calibration log lines appear during batch execution.

**Step 3: Final commit (if any cleanup needed)**

```bash
git add -A
git commit -m "chore: cleanup after TC scaling integration"
```
