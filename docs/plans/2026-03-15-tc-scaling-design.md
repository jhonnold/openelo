# TC Scaling Under Concurrency

## Problem

When fastchess runs with high concurrency, CPUs cannot turbo boost as effectively, so engines run slower than they would on a single core. The time control needs to be scaled up proportionally to compensate, ensuring engines get equivalent thinking time regardless of concurrency level.

## Approach

Measure NPS (nodes per second) degradation per batch by comparing single-instance engine speed against concurrent-instance speed. Use the ratio to scale the TC.

- Benchmark depth: 16 (empirically determined — NPS variance drops below 0.5% CV at this depth)
- Position: startpos (ratio cancels out position-specific NPS differences)
- Per-engine independent ratios, averaged (prevents high-NPS engine from dominating)
- Floor scaling factor at 1.0 (never reduce TC), no upper cap

## Design

### New module: `calibration.ts`

#### `measureNps(binaryPath: string, threads: string, hash: string): Promise<number | null>`

- Spawns one engine process
- Sends: `uci`, waits for `uciok`
- Sends: `setoption name Threads value {threads}` then `setoption name Hash value {hash}` (Threads must be sent before Hash)
- Sends: `isready`, waits for `readyok`
- Sends: `position startpos`, `go depth 16`
- Parses the final `info depth 16` line for `nps`
- Sends: `quit`
- 30-second timeout — kills process and returns `null` on timeout or any error

#### `calibrateTcScaling(engineA: EngineInfo, engineB: EngineInfo, concurrency: number, commonUci: Record<string, string> | null): Promise<number>`

- If `concurrency <= 1`, return `1.0` immediately (no scaling needed)
- Resolve Threads and Hash from merged UCI options (engine-level + common, same merge logic as executor)
- Phase 1: `measureNps` single instance of engine A → `singleA`
- Phase 2: Spawn `concurrency` instances of engine A simultaneously via `measureNps`, average NPS → `concurrentA`
- Phase 3: `measureNps` single instance of engine B → `singleB`
- Phase 4: Spawn `concurrency` instances of engine B simultaneously via `measureNps`, average NPS → `concurrentB`
- `factorA = singleA / concurrentA`, `factorB = singleB / concurrentB`
- Log detailed results: `TC calibration: engineA single=X concurrent=Y (Zx), engineB single=X concurrent=Y (Zx), avg factor=Zx`
- If any measurement returns `null`, log warning, use factor `1.0` for that engine
- Return `Math.max(1.0, (factorA + factorB) / 2)`

#### `scaleTc(tc: string, factor: number): string`

- Split on `+`, parse each part as float, multiply by factor, format to 2 decimal places, rejoin with `+`

### Extract from `executor.ts`

#### `computeConcurrency(uciOptions: Record<string, string>): number`

- Existing logic: `Math.max(1, Math.floor((os.availableParallelism() - 1) / threadsPerEngine))`

### Modify `buildFastchessArgs`

- Accept `concurrency: number` parameter instead of computing it internally
- Accept optional `tcOverride?: string` — when provided, use instead of `list.time_control`

### Modify `executeBatch`

- Compute `concurrency` via `computeConcurrency`
- Call `calibrateTcScaling(engineA, engineB, concurrency, list.common_uci)`
- Call `scaleTc(list.time_control, factor)` for the adjusted TC
- Log: `TC scaled {factor}x: {original} → {scaled}` (or `TC unchanged (factor 1.0)` when no scaling)
- Pass both `concurrency` and adjusted TC to `buildFastchessArgs`

### Error handling

- Any `measureNps` failure (crash, hang, no NPS) → return `null` → that engine's factor treated as `1.0` with warning logged
- If both engines fail → factor `1.0`, warning logged, batch proceeds with original TC
