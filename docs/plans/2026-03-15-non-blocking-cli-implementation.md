# Non-Blocking CLI Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Make all CLI commands non-blocking except `run`, which remains the sole command that spawns fastchess and blocks.

**Architecture:** Move `scheduleMatchups()` calls out of `runExecution()` into the `engine add` and `enroll` CLI handlers so they eagerly schedule at enrollment time. Strip `runExecution()` down to pure batch execution. No new modules, no schema changes.

**Tech Stack:** TypeScript, vitest, better-sqlite3, Commander.js

---

### Task 1: Remove scheduling from `runExecution()`

**Files:**
- Modify: `src/runner.ts:1-116`

**Step 1: Remove `scheduleMatchups` import and call**

In `src/runner.ts`, remove `scheduleMatchups` from the import on line 6:

```ts
// Before (line 6-13):
import {
  scheduleMatchups,
  getPendingBatches,
  getMatchup,
  getBatchesForMatchup,
  isMatchupComplete,
  isListRoundRobinComplete,
  getMatchupsForList,
} from "./scheduler.js";

// After:
import {
  getPendingBatches,
  getMatchup,
  getBatchesForMatchup,
  isMatchupComplete,
  isListRoundRobinComplete,
  getMatchupsForList,
} from "./scheduler.js";
```

Then remove the scheduling block inside `runExecution()` (lines 67-70):

```ts
// Remove this block:
      const { matchupsCreated } = scheduleMatchups(db, list.name);
      if (matchupsCreated > 0) {
        console.log(`Scheduled ${matchupsCreated} new matchup(s) for list "${list.name}".`);
      }
```

**Step 2: Run tests to verify nothing breaks**

Run: `npm test`
Expected: All existing tests pass (no runner tests exist; scheduler/integration tests don't call `runExecution`)

**Step 3: Commit**

```bash
git add src/runner.ts
git commit -m "refactor: remove scheduling from runExecution, make it pure batch executor"
```

---

### Task 2: Make `enroll` command non-blocking with eager scheduling

**Files:**
- Modify: `src/cli.ts:300-322`

**Step 1: Add `scheduleMatchups` to scheduler import**

In `src/cli.ts`, line 23 currently imports from scheduler:

```ts
// Before:
import { getMatchupsForList, getPendingBatches } from "./scheduler.js";

// After:
import { getMatchupsForList, getPendingBatches, scheduleMatchups } from "./scheduler.js";
```

**Step 2: Rewrite the `enroll` action handler**

Replace the `enroll` action handler (lines 304-322) with:

```ts
    .action(async (engineName: string, listName: string, opts: { version?: string }) => {
      const db = getDb(getDbPath());
      initSchema(db);
      try {
        const result = enrollEngine(db, engineName, listName, opts.version);
        if (result.version_changed) {
          console.log(`Updating "${engineName}" to new version on list "${listName}".`);
          performVersionReplacement(db, engineName, listName, opts.version);
        } else if (result.version_changed === false) {
          console.log(`"${engineName}" is already enrolled at the same version. No changes.`);
          return;
        } else {
          console.log(`Enrolled "${engineName}" in list "${listName}".`);
        }

        const { matchupsCreated } = scheduleMatchups(db, listName);
        if (matchupsCreated > 0) {
          console.log(`${matchupsCreated} new matchup(s) scheduled for list "${listName}". Run 'openelo run' to execute.`);
        }
      } finally {
        closeDb();
      }
    });
```

Key changes:
- Removed `await runExecution(db, listName)` from both the version-changed and new-enrollment paths
- Added `scheduleMatchups(db, listName)` after enrollment/version-replacement
- Early return on same-version no-op (skips scheduling)
- Prints informational message with matchup count

**Step 3: Run tests**

Run: `npm test`
Expected: All tests pass

**Step 4: Commit**

```bash
git add src/cli.ts
git commit -m "refactor: make enroll non-blocking, schedule matchups eagerly"
```

---

### Task 3: Make `engine add` command non-blocking with eager scheduling

**Files:**
- Modify: `src/cli.ts:64-91`

**Step 1: Rewrite the existing-engine branch of `engine add`**

Replace lines 76-83 (the `if (enrolledLists.length > 0)` block) with:

```ts
          if (enrolledLists.length > 0) {
            console.log(`Triggering version replacement on ${enrolledLists.length} list(s)...`);
            for (const list of enrolledLists) {
              performVersionReplacement(db, name, list.name, opts.version);
              const { matchupsCreated } = scheduleMatchups(db, list.name);
              console.log(`${matchupsCreated} new matchup(s) scheduled for list "${list.name}". Run 'openelo run' to execute.`);
            }
          }
```

Key changes:
- Removed `await runExecution(db)` (line 82)
- Added `scheduleMatchups()` per list after version replacement
- Prints per-list scheduling summary

**Step 2: Update the `scheduleMatchups` import if not already present**

It was added in Task 2. Verify it's there:
```ts
import { getMatchupsForList, getPendingBatches, scheduleMatchups } from "./scheduler.js";
```

**Step 3: Check if `runExecution` import can be narrowed**

`runExecution` is still needed by the `run` command handler (line 353). Keep the import:
```ts
import { runExecution } from "./runner.js";
```

**Step 4: Run tests**

Run: `npm test`
Expected: All tests pass

**Step 5: Commit**

```bash
git add src/cli.ts
git commit -m "refactor: make engine add non-blocking, schedule matchups eagerly"
```

---

### Task 4: Add integration tests for eager scheduling

**Files:**
- Modify: `tests/integration.test.ts`

**Step 1: Add test for enroll + eager scheduling**

Add this test to the existing `describe("integration: version replacement")` block:

```ts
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
```

**Step 2: Add test for version replacement + eager re-scheduling**

```ts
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
```

**Step 3: Run tests**

Run: `npm test`
Expected: All tests pass, including the 2 new ones

**Step 4: Commit**

```bash
git add tests/integration.test.ts
git commit -m "test: add integration tests for eager matchup scheduling"
```

---

### Task 5: Final verification

**Step 1: Run full test suite**

Run: `npm test`
Expected: All tests pass

**Step 2: Build**

Run: `npm run build`
Expected: Clean build, no errors

**Step 3: Manual smoke test (optional)**

```bash
npx tsx src/index.ts init
npx tsx src/index.ts engine add sf /usr/bin/sf --version 17
npx tsx src/index.ts list create mylist  # (interactive)
npx tsx src/index.ts enroll sf mylist
# Should print: "1 new matchup(s) scheduled..." and return immediately
npx tsx src/index.ts status mylist
# Should show pending matchups
```

**Step 4: Commit design + plan docs if not already committed**

```bash
git add docs/plans/2026-03-15-non-blocking-cli-design.md docs/plans/2026-03-15-non-blocking-cli-implementation.md
git commit -m "docs: add non-blocking CLI design and implementation plan"
```
