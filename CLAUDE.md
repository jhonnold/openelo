# openelo

CLI tool for managing chess engine rating lists using fastchess and ordo.

## Commands

```bash
npm run build     # Build with tsup → dist/index.js
npm run dev       # Run via tsx (dev mode)
npm test          # Run all tests (vitest)
npm run test:watch # Watch mode
npx tsx src/index.ts <command>  # Run CLI directly
```

## Architecture

TypeScript/Node CLI. State lives in `~/.openelo/` (SQLite DB + PGN files + snapshots).

```
src/
  cli.ts          # Commander setup, all command definitions
  db.ts           # SQLite connection, schema init (singleton)
  types.ts        # Shared TypeScript interfaces
  workspace.ts    # File path utilities, directory creation
  lock.ts         # Mutual exclusion lock file
  engine.ts       # Engine CRUD operations
  list.ts         # Rating list CRUD operations
  enrollment.ts   # Enroll/drop + version replacement logic
  scheduler.ts    # Matchup + batch generation (round-robin)
  executor.ts     # Fastchess batch execution, PGN consolidation
  calibration.ts  # NPS benchmarking, TC scaling under concurrency
  rater.ts        # Ordo integration, snapshot management
  recovery.ts     # Crash recovery (RUNNING → PENDING)
  runner.ts       # Execution loop, graceful shutdown, SIGINT
  index.ts        # Entry point
tests/            # One test file per module + integration.test.ts, uses in-memory SQLite
```

## Key Conventions

- **Synchronous file I/O** — PGN writes use `writeFileSync` to match `better-sqlite3`'s sync model
- **Even batch_size** — Enforced at list creation; fastchess plays 2 games per round (color swap)
- **DB singleton** — `getDb()` caches connection; tests call `closeDb()` in afterEach
- **JSON columns** — `uci_options`, `common_uci`, `adjudication` stored as JSON strings, deserialized on read
- **Soft deletes** — Lists use `deleted_at`; matchups use `SUPERSEDED` status

## External Dependencies

- `fastchess` — Must be on PATH for game execution
- `ordo` — Must be on PATH for Elo rating calculation
