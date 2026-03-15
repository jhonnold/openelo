# Non-Blocking CLI Design

## Goal

Make all CLI commands non-blocking except `run`, which is the sole command that executes games (spawns fastchess). Commands like `engine add`, `enroll`, and `drop` should only mutate the database and return immediately.

## Current Behavior

Three commands block by calling `runExecution()`:
- `engine add` — when adding a version to an already-enrolled engine, auto-triggers version replacement + full game execution
- `enroll` — after enrolling, auto-triggers scheduling + execution
- `run` — explicitly runs pending batches

`runExecution()` acquires a lock, schedules matchups, loops through all pending batches (spawning fastchess for each), consolidates PGNs, runs ordo on round-robin completion, then releases the lock.

## Design

### Command Changes

**`engine add`** (existing engine with enrollments):
- `performVersionReplacement()` — unchanged
- `scheduleMatchups()` — called eagerly per enrolled list (moved from `runExecution`)
- Prints: `N new matchup(s) scheduled for list "X". Run 'openelo run' to execute.`
- Removes `await runExecution(db)` call

**`enroll`** (new enrollment or version change):
- New enrollment: inserts enrollment, calls `scheduleMatchups()`, prints summary
- Version change: calls `performVersionReplacement()`, then `scheduleMatchups()`, prints summary
- Same version: no-op (unchanged)
- Removes `await runExecution(db, listName)` call

**`run`** (sole blocking command):
- Removes `scheduleMatchups()` call — purely executes pending batches already in the DB
- Everything else unchanged: lock, crash recovery, batch loop, PGN consolidation, ordo on completion, graceful shutdown

**`drop`** — unchanged (supersede matchups + re-rate inline with ordo)

### Changes to `runExecution()` in `runner.ts`

Remove the `scheduleMatchups()` call. The function becomes:

1. Acquire lock
2. Recover crashed batches
3. For each list: get incomplete matchups from DB, execute batches, consolidate on matchup completion, rate if round-robin complete
4. Release lock

### Side Effects

- `engine add` and `enroll` handlers no longer need to be async (but signatures kept to avoid churn)
- Lock file is only acquired by `run` — enrolling/adding engines works while `run` is in progress; new matchups sit as PENDING until picked up
- This is safe because `better-sqlite3` serializes writes and the runner re-fetches pending batches per matchup
- No schema changes needed

### Test Impact

- Tests exercising `runExecution` through `enroll` or `engine add` paths need updating: assert `scheduleMatchups` called, `runExecution` not called
- `runner.ts` tests need to confirm `scheduleMatchups` is no longer called inside `runExecution`

## Approach

Inline scheduling — `scheduleMatchups()` calls placed directly in `enroll` and `engine add` handlers in `cli.ts`. No new modules or abstractions.
