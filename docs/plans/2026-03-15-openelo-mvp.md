# openelo MVP Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Build a CLI tool that automates chess engine rating list management using fastchess and ordo.

**Architecture:** TypeScript/Node CLI using `commander` for argument parsing, `better-sqlite3` for SQLite storage, and child process spawning for `fastchess`/`ordo` execution. All state lives in `~/.openelo/`. The pipeline is: schedule matchups -> execute batches via fastchess -> rate via ordo.

**Tech Stack:** TypeScript 5, Node 20+, commander, better-sqlite3, vitest, tsup, tsx, @inquirer/prompts, chalk, cli-table3

---

## Design Decisions

1. **Even batch_size enforced** — `batch_size` must be even because fastchess's `-rounds N -repeat` plays 2 games per round (one per side). This is validated at list creation time.
2. **Synchronous file I/O** — PGN concatenation uses `writeFileSync` rather than streams, matching `better-sqlite3`'s synchronous model and avoiding race conditions between DB updates and file writes.
3. **Matchup-at-a-time execution with retry** — The runner processes one matchup completely (with unlimited retries on failed batches) before moving to the next, matching the spec's execution order requirements.
4. **SIGINT handling** — First Ctrl+C sets a shutdown flag and lets the current batch finish. Second Ctrl+C force-exits. The child process reference is tracked to prevent orphans.
5. **Batch cleanup on supersede** — When matchups are superseded (version replacement or drop), their pending/failed batches are also marked complete to prevent the executor from picking up stale work.
6. **Engine UCI options** — Supported via `--uci Key=Value` flag on `engine add`. List-level `common_uci` overrides engine-level options per the spec's precedence rules.

---

## Source Layout

```
src/
  cli.ts            # Commander setup, all command definitions
  db.ts             # SQLite connection, schema init, query helpers
  types.ts          # Shared TypeScript types/interfaces
  workspace.ts      # File path utilities, directory creation
  lock.ts           # Mutual exclusion lock file
  engine.ts         # Engine CRUD operations
  list.ts           # Rating list CRUD operations
  enrollment.ts     # Enroll/drop logic
  scheduler.ts      # Matchup + batch generation
  executor.ts       # Fastchess batch execution, PGN consolidation
  rater.ts          # Ordo integration, snapshot management
  recovery.ts       # Crash recovery logic
  runner.ts         # Execution loop, graceful shutdown, SIGINT handling
  index.ts          # Entry point (#!/usr/bin/env node, calls cli)
tests/
  db.test.ts
  engine.test.ts
  list.test.ts
  enrollment.test.ts
  scheduler.test.ts
  executor.test.ts
  rater.test.ts
  lock.test.ts
  recovery.test.ts
  integration.test.ts
```

---

### Task 1: Project Scaffolding

**Files:**
- Create: `package.json`
- Create: `tsconfig.json`
- Create: `.gitignore`
- Create: `src/index.ts`
- Create: `src/cli.ts`
- Create: `vitest.config.ts`

**Step 1: Initialize package.json**

```bash
cd /home/jhonnold/projects/openelo
```

Create `package.json`:

```json
{
  "name": "openelo",
  "version": "0.1.0",
  "description": "CLI tool for managing chess engine rating lists",
  "type": "module",
  "bin": {
    "openelo": "./dist/index.js"
  },
  "scripts": {
    "build": "tsup",
    "dev": "tsx src/index.ts",
    "test": "vitest run",
    "test:watch": "vitest"
  },
  "engines": {
    "node": ">=20"
  }
}
```

**Step 2: Install dependencies**

Run: `npm install commander better-sqlite3 chalk cli-table3 @inquirer/prompts`
Run: `npm install -D typescript @types/node @types/better-sqlite3 vitest tsup tsx`

**Step 3: Create tsconfig.json**

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ES2022",
    "moduleResolution": "bundler",
    "outDir": "dist",
    "rootDir": "src",
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "forceConsistentCasingInFileNames": true,
    "resolveJsonModule": true,
    "declaration": true,
    "declarationMap": true,
    "sourceMap": true
  },
  "include": ["src"],
  "exclude": ["node_modules", "dist", "tests"]
}
```

**Step 4: Create vitest.config.ts**

```ts
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
  },
});
```

**Step 5: Create tsup.config.ts**

Create `tsup.config.ts`:

```ts
import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  target: "node20",
  clean: true,
  sourcemap: true,
  banner: {
    js: "#!/usr/bin/env node",
  },
});
```

**Step 6: Create .gitignore**

```
node_modules/
dist/
*.tsbuildinfo
```

**Step 7: Create entry point src/index.ts**

```ts
import { createProgram } from "./cli.js";

const program = createProgram();
program.parse();
```

**Step 8: Create minimal CLI src/cli.ts**

```ts
import { Command } from "commander";

export function createProgram(): Command {
  const program = new Command();
  program
    .name("openelo")
    .description("CLI tool for managing chess engine rating lists")
    .version("0.1.0");

  return program;
}
```

**Step 9: Verify build works**

Run: `npx tsup`
Expected: Build succeeds, `dist/index.js` created

**Step 10: Verify CLI runs**

Run: `npx tsx src/index.ts --help`
Expected: Shows help output with "CLI tool for managing chess engine rating lists"

**Step 11: Commit**

```bash
git add package.json package-lock.json tsconfig.json tsup.config.ts vitest.config.ts .gitignore src/index.ts src/cli.ts
git commit -m "chore: scaffold project with TypeScript, commander, vitest, tsup"
```

---

### Task 2: Types and Database Schema

**Files:**
- Create: `src/types.ts`
- Create: `src/db.ts`
- Create: `tests/db.test.ts`

**Step 1: Write the type definitions in src/types.ts**

```ts
export type MatchupStatus = "PENDING" | "IN_PROGRESS" | "COMPLETE" | "SUPERSEDED";
export type BatchStatus = "PENDING" | "RUNNING" | "COMPLETE" | "FAILED";
export type Variant = "standard" | "chess324" | "chess960" | "dfrc";

export interface Engine {
  id: number;
  name: string;
  uci_options: Record<string, string> | null;
  created_at: string;
}

export interface EngineVersion {
  id: number;
  engine_id: number;
  label: string;
  binary_path: string;
  created_at: string;
}

export interface AdjudicationSettings {
  draw?: { move_number: number; move_count: number; score: number };
  resign?: { move_count: number; score: number };
  syzygy_path?: string;
}

export interface RatingList {
  id: number;
  name: string;
  variant: Variant;
  time_control: string;
  opening_book: string;
  common_uci: Record<string, string> | null;
  adjudication: AdjudicationSettings | null;
  games_per_matchup: number;
  batch_size: number;
  deleted_at: string | null;
  created_at: string;
}

export interface Enrollment {
  id: number;
  list_id: number;
  engine_id: number;
  version_id: number;
  created_at: string;
}

export interface Matchup {
  id: number;
  list_id: number;
  engine_a_version_id: number;
  engine_b_version_id: number;
  status: MatchupStatus;
  pgn_path: string | null;
  created_at: string;
}

export interface Batch {
  id: number;
  matchup_id: number;
  batch_number: number;
  status: BatchStatus;
  pgn_path: string | null;
  created_at: string;
}

export interface Snapshot {
  id: number;
  list_id: number;
  timestamp: string;
  directory: string;
}
```

**Step 2: Write failing tests for database initialization in tests/db.test.ts**

```ts
import { describe, it, expect, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import Database from "better-sqlite3";
import { initSchema, getDb, closeDb } from "../src/db.js";

describe("database", () => {
  afterEach(() => {
    closeDb();
  });

  it("should initialize schema on in-memory database", () => {
    const db = getDb(":memory:");
    initSchema(db);

    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all() as { name: string }[];
    const tableNames = tables.map((t) => t.name);

    expect(tableNames).toContain("engines");
    expect(tableNames).toContain("engine_versions");
    expect(tableNames).toContain("lists");
    expect(tableNames).toContain("enrollments");
    expect(tableNames).toContain("matchups");
    expect(tableNames).toContain("batches");
    expect(tableNames).toContain("snapshots");
  });

  it("should enable WAL mode on file-backed database", () => {
    // WAL mode does not work with :memory: databases — use a temp file
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "openelo-db-test-"));
    const dbPath = path.join(tmpDir, "test.db");
    try {
      const db = getDb(dbPath);
      initSchema(db);

      const result = db.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
      expect(result.journal_mode).toBe("wal");
    } finally {
      closeDb();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("should enforce foreign keys", () => {
    const db = getDb(":memory:");
    initSchema(db);

    const result = db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number };
    expect(result.foreign_keys).toBe(1);
  });
});
```

**Step 3: Run tests to verify they fail**

Run: `npx vitest run tests/db.test.ts`
Expected: FAIL — module `../src/db.js` not found

**Step 4: Implement src/db.ts**

```ts
import Database from "better-sqlite3";

let _db: Database.Database | null = null;

export function getDb(path: string): Database.Database {
  if (_db) return _db;

  _db = new Database(path);
  _db.pragma("journal_mode = WAL");
  _db.pragma("foreign_keys = ON");
  return _db;
}

export function closeDb(): void {
  if (_db) {
    _db.close();
    _db = null;
  }
}

export function initSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS engines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      uci_options TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS engine_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      engine_id INTEGER NOT NULL REFERENCES engines(id),
      label TEXT NOT NULL,
      binary_path TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(engine_id, label)
    );

    CREATE TABLE IF NOT EXISTS lists (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      variant TEXT NOT NULL,
      time_control TEXT NOT NULL,
      opening_book TEXT NOT NULL,
      common_uci TEXT,
      adjudication TEXT,
      games_per_matchup INTEGER NOT NULL,
      batch_size INTEGER NOT NULL,
      deleted_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS enrollments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      list_id INTEGER NOT NULL REFERENCES lists(id),
      engine_id INTEGER NOT NULL REFERENCES engines(id),
      version_id INTEGER NOT NULL REFERENCES engine_versions(id),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(list_id, engine_id)
    );

    CREATE TABLE IF NOT EXISTS matchups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      list_id INTEGER NOT NULL REFERENCES lists(id),
      engine_a_version_id INTEGER NOT NULL REFERENCES engine_versions(id),
      engine_b_version_id INTEGER NOT NULL REFERENCES engine_versions(id),
      status TEXT NOT NULL DEFAULT 'PENDING',
      pgn_path TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS batches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      matchup_id INTEGER NOT NULL REFERENCES matchups(id),
      batch_number INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING',
      pgn_path TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(matchup_id, batch_number)
    );

    CREATE TABLE IF NOT EXISTS snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      list_id INTEGER NOT NULL REFERENCES lists(id),
      timestamp TEXT NOT NULL DEFAULT (datetime('now')),
      directory TEXT NOT NULL
    );
  `);
}
```

**Step 5: Run tests to verify they pass**

Run: `npx vitest run tests/db.test.ts`
Expected: All 3 tests PASS

**Step 6: Commit**

```bash
git add src/types.ts src/db.ts tests/db.test.ts
git commit -m "feat: add type definitions and database schema with WAL mode"
```

---

### Task 3: Workspace Management + Init Command

**Files:**
- Create: `src/workspace.ts`
- Create: `tests/workspace.test.ts`
- Modify: `src/cli.ts`

**Step 1: Write failing tests for workspace utilities in tests/workspace.test.ts**

```ts
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import { getWorkspaceDir, getPgnDir, getSnapshotsDir, ensureWorkspace } from "../src/workspace.js";

describe("workspace", () => {
  let testDir: string;

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), "openelo-test-"));
  });

  afterEach(() => {
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  it("should return correct workspace paths", () => {
    expect(getWorkspaceDir(testDir)).toBe(testDir);
    expect(getPgnDir(testDir)).toBe(path.join(testDir, "pgn"));
    expect(getSnapshotsDir(testDir)).toBe(path.join(testDir, "snapshots"));
  });

  it("should create workspace directories", () => {
    ensureWorkspace(testDir);

    expect(fs.existsSync(testDir)).toBe(true);
    expect(fs.existsSync(path.join(testDir, "pgn"))).toBe(true);
    expect(fs.existsSync(path.join(testDir, "snapshots"))).toBe(true);
  });
});
```

**Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/workspace.test.ts`
Expected: FAIL — module not found

**Step 3: Implement src/workspace.ts**

```ts
import fs from "fs";
import path from "path";
import os from "os";

const DEFAULT_WORKSPACE = path.join(os.homedir(), ".openelo");

export function getWorkspaceDir(base?: string): string {
  return base ?? DEFAULT_WORKSPACE;
}

export function getDbPath(base?: string): string {
  return path.join(getWorkspaceDir(base), "openelo.db");
}

export function getLockPath(base?: string): string {
  return path.join(getWorkspaceDir(base), "openelo.lock");
}

export function getPgnDir(base?: string): string {
  return path.join(getWorkspaceDir(base), "pgn");
}

export function getSnapshotsDir(base?: string): string {
  return path.join(getWorkspaceDir(base), "snapshots");
}

export function getListPgnDir(listName: string, base?: string): string {
  return path.join(getPgnDir(base), listName);
}

export function getListArchiveDir(listName: string, base?: string): string {
  return path.join(getListPgnDir(listName, base), "archive");
}

export function getListBatchesDir(listName: string, base?: string): string {
  return path.join(getListPgnDir(listName, base), "batches");
}

export function getListSnapshotsDir(listName: string, base?: string): string {
  return path.join(getSnapshotsDir(base), listName);
}

export function ensureWorkspace(base?: string): void {
  const ws = getWorkspaceDir(base);
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(getPgnDir(base), { recursive: true });
  fs.mkdirSync(getSnapshotsDir(base), { recursive: true });
}

export function ensureListDirs(listName: string, base?: string): void {
  fs.mkdirSync(getListPgnDir(listName, base), { recursive: true });
  fs.mkdirSync(getListArchiveDir(listName, base), { recursive: true });
  fs.mkdirSync(getListBatchesDir(listName, base), { recursive: true });
  fs.mkdirSync(getListSnapshotsDir(listName, base), { recursive: true });
}
```

**Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/workspace.test.ts`
Expected: All tests PASS

**Step 5: Add `init` command to src/cli.ts**

Update `src/cli.ts` to add the init command:

```ts
import { Command } from "commander";
import { ensureWorkspace, getDbPath } from "./workspace.js";
import { getDb, initSchema, closeDb } from "./db.js";

export function createProgram(): Command {
  const program = new Command();
  program
    .name("openelo")
    .description("CLI tool for managing chess engine rating lists")
    .version("0.1.0");

  program
    .command("init")
    .description("Initialize workspace (database, directories)")
    .action(() => {
      ensureWorkspace();
      const db = getDb(getDbPath());
      initSchema(db);
      closeDb();
      console.log("Workspace initialized at ~/.openelo/");
    });

  return program;
}
```

**Step 6: Verify init command runs**

Run: `npx tsx src/index.ts init`
Expected: "Workspace initialized at ~/.openelo/"

**Step 7: Commit**

```bash
git add src/workspace.ts src/cli.ts tests/workspace.test.ts
git commit -m "feat: add workspace management and init command"
```

---

### Task 4: Engine Management

**Files:**
- Create: `src/engine.ts`
- Create: `tests/engine.test.ts`
- Modify: `src/cli.ts`

**Step 1: Write failing tests in tests/engine.test.ts**

```ts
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
```

**Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/engine.test.ts`
Expected: FAIL

**Step 3: Implement src/engine.ts**

```ts
import type Database from "better-sqlite3";
import type { Engine, EngineVersion } from "./types.js";

export function addEngine(
  db: Database.Database,
  name: string,
  binaryPath: string,
  versionLabel: string,
  uciOptions?: Record<string, string>,
): Engine {
  const existing = db.prepare("SELECT * FROM engines WHERE name = ?").get(name) as Engine | undefined;
  if (existing) {
    throw new Error(`Engine "${name}" already exists. Use addVersion() to add a new version.`);
  }

  const result = db
    .prepare("INSERT INTO engines (name, uci_options) VALUES (?, ?)")
    .run(name, uciOptions ? JSON.stringify(uciOptions) : null);
  const engineId = result.lastInsertRowid as number;

  db.prepare("INSERT INTO engine_versions (engine_id, label, binary_path) VALUES (?, ?, ?)").run(
    engineId,
    versionLabel,
    binaryPath,
  );

  return getEngineById(db, engineId);
}

export function setEngineUciOptions(
  db: Database.Database,
  engineName: string,
  uciOptions: Record<string, string>,
): void {
  const engine = getEngine(db, engineName);
  db.prepare("UPDATE engines SET uci_options = ? WHERE id = ?").run(JSON.stringify(uciOptions), engine.id);
}

export function addVersion(
  db: Database.Database,
  engineName: string,
  binaryPath: string,
  versionLabel: string,
): EngineVersion {
  const engine = getEngine(db, engineName);

  const existing = db
    .prepare("SELECT * FROM engine_versions WHERE engine_id = ? AND label = ?")
    .get(engine.id, versionLabel);
  if (existing) {
    throw new Error(`Version "${versionLabel}" already exists for engine "${engineName}".`);
  }

  const result = db
    .prepare("INSERT INTO engine_versions (engine_id, label, binary_path) VALUES (?, ?, ?)")
    .run(engine.id, versionLabel, binaryPath);

  return db.prepare("SELECT * FROM engine_versions WHERE id = ?").get(result.lastInsertRowid) as EngineVersion;
}

export function getEngine(db: Database.Database, name: string): Engine {
  const engine = db.prepare("SELECT * FROM engines WHERE name = ?").get(name) as Engine | undefined;
  if (!engine) {
    throw new Error(`Engine "${name}" not found.`);
  }
  return deserializeEngine(engine);
}

export function getEngineById(db: Database.Database, id: number): Engine {
  return deserializeEngine(db.prepare("SELECT * FROM engines WHERE id = ?").get(id) as Engine);
}

function deserializeEngine(row: Engine): Engine {
  return {
    ...row,
    uci_options: row.uci_options ? JSON.parse(row.uci_options as unknown as string) : null,
  };
}

export function listEngines(db: Database.Database): Engine[] {
  return db.prepare("SELECT * FROM engines ORDER BY name").all() as Engine[];
}

export function getVersions(db: Database.Database, engineName: string): EngineVersion[] {
  const engine = getEngine(db, engineName);
  return db
    .prepare("SELECT * FROM engine_versions WHERE engine_id = ? ORDER BY id")
    .all(engine.id) as EngineVersion[];
}

export function getLatestVersion(db: Database.Database, engineName: string): EngineVersion | null {
  const engine = getEngine(db, engineName);
  return (
    (db
      .prepare("SELECT * FROM engine_versions WHERE engine_id = ? ORDER BY id DESC LIMIT 1")
      .get(engine.id) as EngineVersion | undefined) ?? null
  );
}

export function getVersion(db: Database.Database, engineName: string, label: string): EngineVersion {
  const engine = getEngine(db, engineName);
  const version = db
    .prepare("SELECT * FROM engine_versions WHERE engine_id = ? AND label = ?")
    .get(engine.id, label) as EngineVersion | undefined;
  if (!version) {
    throw new Error(`Version "${label}" not found for engine "${engineName}".`);
  }
  return version;
}

export function getVersionById(db: Database.Database, id: number): EngineVersion {
  return db.prepare("SELECT * FROM engine_versions WHERE id = ?").get(id) as EngineVersion;
}

export function isEngineEnrolled(db: Database.Database, engineName: string): boolean {
  const engine = getEngine(db, engineName);
  const row = db
    .prepare(
      "SELECT COUNT(*) as count FROM enrollments e JOIN lists l ON e.list_id = l.id WHERE e.engine_id = ? AND l.deleted_at IS NULL",
    )
    .get(engine.id) as { count: number };
  return row.count > 0;
}

export function removeEngine(db: Database.Database, engineName: string): void {
  const engine = getEngine(db, engineName);
  if (isEngineEnrolled(db, engineName)) {
    throw new Error(`Engine "${engineName}" is enrolled in one or more lists. Drop it from all lists first.`);
  }

  db.prepare("DELETE FROM engine_versions WHERE engine_id = ?").run(engine.id);
  db.prepare("DELETE FROM engines WHERE id = ?").run(engine.id);
}
```

**Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/engine.test.ts`
Expected: All 7 tests PASS

**Step 5: Add engine commands to src/cli.ts**

Add an `engine` subcommand group to `createProgram()`:

```ts
// Add these imports at the top of cli.ts
import {
  addEngine,
  addVersion,
  listEngines,
  getEngine,
  getVersions,
  removeEngine,
  isEngineEnrolled,
  setEngineUciOptions,
} from "./engine.js";
import chalk from "chalk";
import Table from "cli-table3";

// Add this helper function in cli.ts (outside createProgram):
function parseUciFlags(uci?: string[]): Record<string, string> | null {
  if (!uci || uci.length === 0) return null;
  const result: Record<string, string> = {};
  for (const pair of uci) {
    const eqIdx = pair.indexOf("=");
    if (eqIdx === -1) throw new Error(`Invalid UCI option "${pair}". Expected Key=Value format.`);
    result[pair.slice(0, eqIdx)] = pair.slice(eqIdx + 1);
  }
  return result;
}

// Inside createProgram(), after the init command:

  const engine = program.command("engine").description("Manage engines");

  // NOTE: This handler is a simple placeholder. Task 13 REPLACES this entire
  // action with an async handler that triggers the version replacement flow.
  engine
    .command("add <name> <path>")
    .requiredOption("--version <label>", "Version label")
    .option("--uci <options...>", "Engine-specific UCI options as Key=Value pairs")
    .description("Register an engine with a version (or add a version to existing engine)")
    .action((name: string, binaryPath: string, opts: { version: string; uci?: string[] }) => {
      const db = getDb(getDbPath());
      initSchema(db);
      try {
        const uciOptions = parseUciFlags(opts.uci);
        const existing = db.prepare("SELECT * FROM engines WHERE name = ?").get(name);
        if (existing) {
          addVersion(db, name, binaryPath, opts.version);
          if (uciOptions) setEngineUciOptions(db, name, uciOptions);
          console.log(`Added version "${opts.version}" to engine "${name}".`);
        } else {
          addEngine(db, name, binaryPath, opts.version, uciOptions ?? undefined);
          console.log(`Registered engine "${name}" with version "${opts.version}".`);
        }
      } finally {
        closeDb();
      }
    });

  engine
    .command("list")
    .description("List all engines")
    .action(() => {
      const db = getDb(getDbPath());
      initSchema(db);
      try {
        const engines = listEngines(db);
        if (engines.length === 0) {
          console.log("No engines registered.");
          return;
        }
        const table = new Table({ head: ["Name", "Versions"] });
        for (const e of engines) {
          const versions = getVersions(db, e.name);
          table.push([e.name, versions.map((v) => v.label).join(", ")]);
        }
        console.log(table.toString());
      } finally {
        closeDb();
      }
    });

  engine
    .command("versions <name>")
    .description("Show all versions of an engine")
    .action((name: string) => {
      const db = getDb(getDbPath());
      initSchema(db);
      try {
        const versions = getVersions(db, name);
        const table = new Table({ head: ["Label", "Binary Path", "Added"] });
        for (const v of versions) {
          table.push([v.label, v.binary_path, v.created_at]);
        }
        console.log(table.toString());
      } finally {
        closeDb();
      }
    });

  engine
    .command("remove <name>")
    .description("Remove an engine (blocked if enrolled in any list)")
    .action((name: string) => {
      const db = getDb(getDbPath());
      initSchema(db);
      try {
        removeEngine(db, name);
        console.log(`Removed engine "${name}".`);
      } finally {
        closeDb();
      }
    });
```

**Step 6: Test CLI engine commands manually**

Run: `npx tsx src/index.ts engine add stockfish /usr/bin/sf --version 17`
Expected: `Registered engine "stockfish" with version "17".`

Run: `npx tsx src/index.ts engine list`
Expected: Table showing stockfish

**Step 7: Commit**

```bash
git add src/engine.ts tests/engine.test.ts src/cli.ts
git commit -m "feat: add engine management (add, list, versions, remove)"
```

---

### Task 5: Rating List Management

**Files:**
- Create: `src/list.ts`
- Create: `tests/list.test.ts`
- Modify: `src/cli.ts`

**Step 1: Write failing tests in tests/list.test.ts**

```ts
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
```

**Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/list.test.ts`
Expected: FAIL

**Step 3: Implement src/list.ts**

```ts
import type Database from "better-sqlite3";
import type { RatingList, Enrollment, Variant, AdjudicationSettings } from "./types.js";

export interface CreateListOptions {
  name: string;
  variant: Variant;
  time_control: string;
  opening_book: string;
  common_uci: Record<string, string> | null;
  adjudication: AdjudicationSettings | null;
  games_per_matchup: number;
  batch_size: number;
}

export function createList(db: Database.Database, opts: CreateListOptions): RatingList {
  if (opts.games_per_matchup % opts.batch_size !== 0) {
    throw new Error(
      `games_per_matchup (${opts.games_per_matchup}) must be evenly divisible by batch_size (${opts.batch_size}).`,
    );
  }
  if (opts.batch_size % 2 !== 0) {
    throw new Error(
      `batch_size (${opts.batch_size}) must be even (fastchess plays 2 games per round for color fairness).`,
    );
  }

  const result = db
    .prepare(
      `INSERT INTO lists (name, variant, time_control, opening_book, common_uci, adjudication, games_per_matchup, batch_size)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      opts.name,
      opts.variant,
      opts.time_control,
      opts.opening_book,
      opts.common_uci ? JSON.stringify(opts.common_uci) : null,
      opts.adjudication ? JSON.stringify(opts.adjudication) : null,
      opts.games_per_matchup,
      opts.batch_size,
    );

  return getListById(db, result.lastInsertRowid as number);
}

export function getList(db: Database.Database, name: string): RatingList {
  const row = db.prepare("SELECT * FROM lists WHERE name = ?").get(name) as RatingList | undefined;
  if (!row) throw new Error(`Rating list "${name}" not found.`);
  return deserializeList(row);
}

export function getActiveList(db: Database.Database, name: string): RatingList {
  const list = getList(db, name);
  if (list.deleted_at) throw new Error(`Rating list "${name}" has been removed.`);
  return list;
}

export function getListById(db: Database.Database, id: number): RatingList {
  const row = db.prepare("SELECT * FROM lists WHERE id = ?").get(id) as RatingList;
  return deserializeList(row);
}

export function getActiveLists(db: Database.Database): RatingList[] {
  const rows = db.prepare("SELECT * FROM lists WHERE deleted_at IS NULL ORDER BY name").all() as RatingList[];
  return rows.map(deserializeList);
}

export function softDeleteList(db: Database.Database, name: string): void {
  const list = getList(db, name);
  db.prepare("UPDATE lists SET deleted_at = datetime('now') WHERE id = ?").run(list.id);
}

export function getListEnrollments(
  db: Database.Database,
  listId: number,
): Enrollment[] {
  return db.prepare("SELECT * FROM enrollments WHERE list_id = ?").all(listId) as Enrollment[];
}

function deserializeList(row: RatingList): RatingList {
  return {
    ...row,
    common_uci: row.common_uci ? JSON.parse(row.common_uci as unknown as string) : null,
    adjudication: row.adjudication ? JSON.parse(row.adjudication as unknown as string) : null,
  };
}
```

**Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/list.test.ts`
Expected: All 5 tests PASS

**Step 5: Add list commands to src/cli.ts**

Add imports and the `list` subcommand group:

```ts
import { createList, getActiveList, getActiveLists, softDeleteList, getListEnrollments } from "./list.js";
import { getVersionById } from "./engine.js";
import { ensureListDirs } from "./workspace.js";
import { select, input, number, confirm } from "@inquirer/prompts";

// Inside createProgram():

  const list = program.command("list").description("Manage rating lists");

  list
    .command("create <name>")
    .description("Create a rating list (interactive prompts for config)")
    .action(async (name: string) => {
      const db = getDb(getDbPath());
      initSchema(db);
      try {
        const variant = await select({
          message: "Game variant:",
          choices: [
            { value: "standard" },
            { value: "chess324" },
            { value: "chess960" },
            { value: "dfrc" },
          ],
        });

        const time_control = await input({ message: "Time control (e.g., 10+0.1):" });
        const opening_book = await input({ message: "Opening book path:" });

        const hasCommonUci = await confirm({ message: "Set common UCI options (Threads, Hash, etc.)?" });
        let common_uci: Record<string, string> | null = null;
        if (hasCommonUci) {
          common_uci = {};
          const threads = await input({ message: "Threads:", default: "1" });
          const hash = await input({ message: "Hash (MB):", default: "64" });
          common_uci["Threads"] = threads;
          common_uci["Hash"] = hash;
          // Allow arbitrary additional UCI options
          let addMore = await confirm({ message: "Add more UCI options?", default: false });
          while (addMore) {
            const key = await input({ message: "Option name:" });
            const val = await input({ message: `Value for ${key}:` });
            common_uci[key] = val;
            addMore = await confirm({ message: "Add more UCI options?", default: false });
          }
        }

        const hasAdjudication = await confirm({ message: "Configure adjudication?" });
        let adjudication = null;
        if (hasAdjudication) {
          adjudication = {};
          const hasDraw = await confirm({ message: "Enable draw adjudication?" });
          if (hasDraw) {
            const move_number = await number({ message: "Draw: minimum move number:", default: 40 });
            const move_count = await number({ message: "Draw: consecutive move count:", default: 8 });
            const score = await number({ message: "Draw: max abs score (cp):", default: 10 });
            (adjudication as any).draw = { move_number, move_count, score };
          }
          const hasResign = await confirm({ message: "Enable resign adjudication?" });
          if (hasResign) {
            const move_count = await number({ message: "Resign: consecutive move count:", default: 3 });
            const score = await number({ message: "Resign: score threshold (cp):", default: 700 });
            (adjudication as any).resign = { move_count, score };
          }
          const hasSyzygy = await confirm({ message: "Enable syzygy tablebase adjudication?" });
          if (hasSyzygy) {
            const syzygy_path = await input({ message: "Syzygy tablebase path:" });
            (adjudication as any).syzygy_path = syzygy_path;
          }
        }

        const games_per_matchup = (await number({ message: "Games per matchup:", default: 1000 }))!;
        const batch_size = (await number({ message: "Batch size:", default: 10 }))!;

        const newList = createList(db, {
          name,
          variant: variant as any,
          time_control,
          opening_book,
          common_uci,
          adjudication,
          games_per_matchup,
          batch_size,
        });

        ensureListDirs(name);
        console.log(`Created rating list "${newList.name}".`);
      } finally {
        closeDb();
      }
    });

  list
    .command("show <name>")
    .description("Show config, enrollments, completion status")
    .action((name: string) => {
      const db = getDb(getDbPath());
      initSchema(db);
      try {
        const l = getActiveList(db, name);
        console.log(chalk.bold(`Rating List: ${l.name}`));
        console.log(`  Variant:          ${l.variant}`);
        console.log(`  Time Control:     ${l.time_control}`);
        console.log(`  Opening Book:     ${l.opening_book}`);
        console.log(`  Games/Matchup:    ${l.games_per_matchup}`);
        console.log(`  Batch Size:       ${l.batch_size}`);
        if (l.common_uci) console.log(`  Common UCI:       ${JSON.stringify(l.common_uci)}`);
        if (l.adjudication) console.log(`  Adjudication:     ${JSON.stringify(l.adjudication)}`);

        const enrollments = getListEnrollments(db, l.id);
        if (enrollments.length > 0) {
          console.log(chalk.bold("\nEnrolled Engines:"));
          const table = new Table({ head: ["Engine", "Version", "Binary"] });
          for (const e of enrollments) {
            const version = getVersionById(db, e.version_id);
            const eng = getEngineById(db, version.engine_id);
            table.push([eng.name, version.label, version.binary_path]);
          }
          console.log(table.toString());
        }

        // Completion status (requires scheduler imports — added in Task 12)
        const matchups = db
          .prepare("SELECT status, COUNT(*) as count FROM matchups WHERE list_id = ? AND status != 'SUPERSEDED' GROUP BY status")
          .all(l.id) as { status: string; count: number }[];
        if (matchups.length > 0) {
          console.log(chalk.bold("\nCompletion:"));
          for (const row of matchups) {
            console.log(`  ${row.status}: ${row.count} matchup(s)`);
          }
          const pendingBatches = db
            .prepare(
              `SELECT COUNT(*) as count FROM batches b JOIN matchups m ON b.matchup_id = m.id
               WHERE m.list_id = ? AND b.status IN ('PENDING','FAILED') AND m.status != 'SUPERSEDED'`,
            )
            .get(l.id) as { count: number };
          console.log(`  Pending batches: ${pendingBatches.count}`);
        }
      } finally {
        closeDb();
      }
    });

  list
    .command("remove <name>")
    .description("Soft-delete a rating list (preserves data on disk)")
    .action((name: string) => {
      const db = getDb(getDbPath());
      initSchema(db);
      try {
        softDeleteList(db, name);
        console.log(`Removed rating list "${name}" (data preserved on disk).`);
      } finally {
        closeDb();
      }
    });
```

Add import for `getEngineById` at the top:
```ts
import { addEngine, addVersion, listEngines, getEngine, getEngineById, getVersions, removeEngine } from "./engine.js";
```

**Step 6: Commit**

```bash
git add src/list.ts tests/list.test.ts src/cli.ts
git commit -m "feat: add rating list management (create, show, remove)"
```

---

### Task 6: Enrollment and Drop

**Files:**
- Create: `src/enrollment.ts`
- Create: `tests/enrollment.test.ts`
- Modify: `src/cli.ts`

**Step 1: Write failing tests in tests/enrollment.test.ts**

```ts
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
```

**Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/enrollment.test.ts`
Expected: FAIL

**Step 3: Implement src/enrollment.ts**

```ts
import type Database from "better-sqlite3";
import type { Enrollment } from "./types.js";
import { getEngine, getLatestVersion, getVersion, getVersionById } from "./engine.js";
import { getActiveList } from "./list.js";

export interface EnrollResult extends Enrollment {
  version_changed?: boolean;
}

export function enrollEngine(
  db: Database.Database,
  engineName: string,
  listName: string,
  versionLabel?: string,
): EnrollResult {
  const engine = getEngine(db, engineName);
  const list = getActiveList(db, listName);

  const version = versionLabel
    ? getVersion(db, engineName, versionLabel)
    : getLatestVersion(db, engineName);

  if (!version) {
    throw new Error(`No versions found for engine "${engineName}".`);
  }

  const existing = db
    .prepare("SELECT * FROM enrollments WHERE list_id = ? AND engine_id = ?")
    .get(list.id, engine.id) as Enrollment | undefined;

  if (existing) {
    if (existing.version_id === version.id) {
      return { ...existing, version_changed: false };
    }

    // Version changed — do NOT update enrollment here.
    // performVersionReplacement reads the old version_id to supersede matchups,
    // then updates the enrollment itself.
    return { ...existing, version_changed: true };
  }

  const result = db
    .prepare("INSERT INTO enrollments (list_id, engine_id, version_id) VALUES (?, ?, ?)")
    .run(list.id, engine.id, version.id);

  return db.prepare("SELECT * FROM enrollments WHERE id = ?").get(result.lastInsertRowid) as EnrollResult;
}

export function dropEngine(db: Database.Database, engineName: string, listName: string): void {
  const engine = getEngine(db, engineName);
  const list = getActiveList(db, listName);

  const existing = db
    .prepare("SELECT * FROM enrollments WHERE list_id = ? AND engine_id = ?")
    .get(list.id, engine.id) as Enrollment | undefined;

  if (!existing) {
    throw new Error(`Engine "${engineName}" is not enrolled in list "${listName}".`);
  }

  db.prepare("DELETE FROM enrollments WHERE id = ?").run(existing.id);
}

export function getEnrollment(
  db: Database.Database,
  engineName: string,
  listName: string,
): Enrollment | null {
  const engine = getEngine(db, engineName);
  const list = getActiveList(db, listName);

  return (
    (db
      .prepare("SELECT * FROM enrollments WHERE list_id = ? AND engine_id = ?")
      .get(list.id, engine.id) as Enrollment | undefined) ?? null
  );
}

export function getActiveEnrollments(db: Database.Database, listName: string): Enrollment[] {
  const list = getActiveList(db, listName);
  return db.prepare("SELECT * FROM enrollments WHERE list_id = ?").all(list.id) as Enrollment[];
}
```

**Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/enrollment.test.ts`
Expected: All 6 tests PASS

**Step 5: Add enroll/drop commands to src/cli.ts**

```ts
import { enrollEngine, dropEngine } from "./enrollment.js";

// Inside createProgram():

  program
    .command("enroll <engine> <list>")
    .option("--version <v>", "Specific version to enroll")
    .description("Add engine to a rating list")
    .action((engineName: string, listName: string, opts: { version?: string }) => {
      const db = getDb(getDbPath());
      initSchema(db);
      try {
        const result = enrollEngine(db, engineName, listName, opts.version);
        if (result.version_changed) {
          console.log(`Updated "${engineName}" to new version on list "${listName}".`);
          // Version replacement execution handled in Task 13
        } else if (result.version_changed === false) {
          console.log(`"${engineName}" is already enrolled at the same version. No changes.`);
        } else {
          console.log(`Enrolled "${engineName}" in list "${listName}".`);
          // Auto-execution handled in Task 13
        }
      } finally {
        closeDb();
      }
    });

  program
    .command("drop <engine> <list>")
    .description("Remove engine from a rating list")
    .action((engineName: string, listName: string) => {
      const db = getDb(getDbPath());
      initSchema(db);
      try {
        dropEngine(db, engineName, listName);
        console.log(`Dropped "${engineName}" from list "${listName}".`);
        // Supersede matchups + re-rate handled in Task 13
      } finally {
        closeDb();
      }
    });
```

**Step 6: Commit**

```bash
git add src/enrollment.ts tests/enrollment.test.ts src/cli.ts
git commit -m "feat: add enrollment and drop commands"
```

---

### Task 7: Scheduler (Matchup + Batch Generation)

**Files:**
- Create: `src/scheduler.ts`
- Create: `tests/scheduler.test.ts`

**Step 1: Write failing tests in tests/scheduler.test.ts**

```ts
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { getDb, initSchema, closeDb } from "../src/db.js";
import { addEngine } from "../src/engine.js";
import { createList } from "../src/list.js";
import { enrollEngine } from "../src/enrollment.js";
import { scheduleMatchups, getPendingBatches, getMatchupsForList } from "../src/scheduler.js";
import type { Matchup, Batch } from "../src/types.js";

describe("scheduler", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = getDb(":memory:");
    initSchema(db);
    addEngine(db, "stockfish", "/usr/bin/sf17", "17");
    addEngine(db, "lc0", "/usr/bin/lc0", "0.30");
    addEngine(db, "ethereal", "/usr/bin/ethereal", "14");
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

  it("should generate matchups for a round-robin of 3 engines", () => {
    enrollEngine(db, "stockfish", "bullet");
    enrollEngine(db, "lc0", "bullet");
    enrollEngine(db, "ethereal", "bullet");

    const { matchupsCreated } = scheduleMatchups(db, "bullet");

    // 3 engines = 3 matchups (A-B, A-C, B-C)
    expect(matchupsCreated).toBe(3);

    const matchups = getMatchupsForList(db, "bullet");
    expect(matchups).toHaveLength(3);
  });

  it("should generate correct number of batches per matchup", () => {
    enrollEngine(db, "stockfish", "bullet");
    enrollEngine(db, "lc0", "bullet");

    scheduleMatchups(db, "bullet");

    // 100 games / 10 batch_size = 10 batches
    const batches = getPendingBatches(db, "bullet");
    expect(batches).toHaveLength(10);
  });

  it("should not create duplicate matchups on re-schedule", () => {
    enrollEngine(db, "stockfish", "bullet");
    enrollEngine(db, "lc0", "bullet");

    scheduleMatchups(db, "bullet");
    const { matchupsCreated } = scheduleMatchups(db, "bullet");

    expect(matchupsCreated).toBe(0);
    const matchups = getMatchupsForList(db, "bullet");
    expect(matchups).toHaveLength(1);
  });

  it("should add new matchups when a new engine is enrolled", () => {
    enrollEngine(db, "stockfish", "bullet");
    enrollEngine(db, "lc0", "bullet");
    scheduleMatchups(db, "bullet");

    enrollEngine(db, "ethereal", "bullet");
    const { matchupsCreated } = scheduleMatchups(db, "bullet");

    // 2 new matchups: ethereal-stockfish, ethereal-lc0
    expect(matchupsCreated).toBe(2);
    const matchups = getMatchupsForList(db, "bullet");
    expect(matchups).toHaveLength(3);
  });
});
```

**Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/scheduler.test.ts`
Expected: FAIL

**Step 3: Implement src/scheduler.ts**

```ts
import type Database from "better-sqlite3";
import type { Matchup, Batch, Enrollment } from "./types.js";
import { getActiveList } from "./list.js";

export function scheduleMatchups(
  db: Database.Database,
  listName: string,
): { matchupsCreated: number } {
  const list = getActiveList(db, listName);
  const enrollments = db
    .prepare("SELECT * FROM enrollments WHERE list_id = ?")
    .all(list.id) as Enrollment[];

  if (enrollments.length < 2) {
    return { matchupsCreated: 0 };
  }

  let matchupsCreated = 0;
  const batchCount = list.games_per_matchup / list.batch_size;

  const insertMatchup = db.prepare(
    "INSERT INTO matchups (list_id, engine_a_version_id, engine_b_version_id) VALUES (?, ?, ?)",
  );
  const insertBatch = db.prepare(
    "INSERT INTO batches (matchup_id, batch_number) VALUES (?, ?)",
  );

  const createMatchupsTransaction = db.transaction(() => {
    for (let i = 0; i < enrollments.length; i++) {
      for (let j = i + 1; j < enrollments.length; j++) {
        const vA = enrollments[i].version_id;
        const vB = enrollments[j].version_id;

        // Check if a non-superseded matchup already exists for this pair
        const existing = db
          .prepare(
            `SELECT id FROM matchups
             WHERE list_id = ? AND status != 'SUPERSEDED'
             AND ((engine_a_version_id = ? AND engine_b_version_id = ?)
               OR (engine_a_version_id = ? AND engine_b_version_id = ?))`,
          )
          .get(list.id, vA, vB, vB, vA);

        if (existing) continue;

        const result = insertMatchup.run(list.id, vA, vB);
        const matchupId = result.lastInsertRowid as number;

        for (let b = 1; b <= batchCount; b++) {
          insertBatch.run(matchupId, b);
        }

        matchupsCreated++;
      }
    }
  });

  createMatchupsTransaction();
  return { matchupsCreated };
}

export function getMatchupsForList(
  db: Database.Database,
  listName: string,
  includeSuperseded = false,
): Matchup[] {
  const list = getActiveList(db, listName);
  const query = includeSuperseded
    ? "SELECT * FROM matchups WHERE list_id = ? ORDER BY id"
    : "SELECT * FROM matchups WHERE list_id = ? AND status != 'SUPERSEDED' ORDER BY id";
  return db.prepare(query).all(list.id) as Matchup[];
}

export function getPendingBatches(db: Database.Database, listName: string): Batch[] {
  const list = getActiveList(db, listName);
  return db
    .prepare(
      `SELECT b.* FROM batches b
       JOIN matchups m ON b.matchup_id = m.id
       WHERE m.list_id = ? AND b.status IN ('PENDING', 'FAILED') AND m.status != 'SUPERSEDED'
       ORDER BY m.id, b.batch_number`,
    )
    .all(list.id) as Batch[];
}

export function getAllPendingBatches(db: Database.Database): Batch[] {
  return db
    .prepare(
      `SELECT b.* FROM batches b
       JOIN matchups m ON b.matchup_id = m.id
       JOIN lists l ON m.list_id = l.id
       WHERE b.status IN ('PENDING', 'FAILED') AND m.status != 'SUPERSEDED' AND l.deleted_at IS NULL
       ORDER BY l.id, m.id, b.batch_number`,
    )
    .all() as Batch[];
}

export function getMatchup(db: Database.Database, matchupId: number): Matchup {
  return db.prepare("SELECT * FROM matchups WHERE id = ?").get(matchupId) as Matchup;
}

export function getBatchesForMatchup(db: Database.Database, matchupId: number): Batch[] {
  return db
    .prepare("SELECT * FROM batches WHERE matchup_id = ? ORDER BY batch_number")
    .all(matchupId) as Batch[];
}

export function isMatchupComplete(db: Database.Database, matchupId: number): boolean {
  const row = db
    .prepare("SELECT COUNT(*) as count FROM batches WHERE matchup_id = ? AND status != 'COMPLETE'")
    .get(matchupId) as { count: number };
  return row.count === 0;
}

export function isListRoundRobinComplete(db: Database.Database, listName: string): boolean {
  const list = getActiveList(db, listName);

  // Must have at least one non-superseded COMPLETE matchup
  const hasComplete = db
    .prepare("SELECT COUNT(*) as count FROM matchups WHERE list_id = ? AND status = 'COMPLETE'")
    .get(list.id) as { count: number };
  if (hasComplete.count === 0) return false;

  // And no non-superseded incomplete matchups remain
  const incomplete = db
    .prepare(
      `SELECT COUNT(*) as count FROM matchups
       WHERE list_id = ? AND status != 'SUPERSEDED' AND status != 'COMPLETE'`,
    )
    .get(list.id) as { count: number };
  return incomplete.count === 0;
}

export function supersedeMatchupsForEngine(
  db: Database.Database,
  listId: number,
  versionId: number,
): Matchup[] {
  const matchups = db
    .prepare(
      `SELECT * FROM matchups
       WHERE list_id = ? AND status != 'SUPERSEDED'
       AND (engine_a_version_id = ? OR engine_b_version_id = ?)`,
    )
    .all(listId, versionId, versionId) as Matchup[];

  if (matchups.length > 0) {
    const matchupIds = matchups.map((m) => m.id);

    // Cancel any pending/failed batches for these matchups
    db.prepare(
      `UPDATE batches SET status = 'COMPLETE'
       WHERE matchup_id IN (${matchupIds.map(() => "?").join(",")})
       AND status IN ('PENDING', 'FAILED')`,
    ).run(...matchupIds);

    // Supersede the matchups themselves
    db.prepare(
      `UPDATE matchups SET status = 'SUPERSEDED'
       WHERE list_id = ? AND status != 'SUPERSEDED'
       AND (engine_a_version_id = ? OR engine_b_version_id = ?)`,
    ).run(listId, versionId, versionId);
  }

  return matchups;
}
```

**Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/scheduler.test.ts`
Expected: All 4 tests PASS

**Step 5: Commit**

```bash
git add src/scheduler.ts tests/scheduler.test.ts
git commit -m "feat: add scheduler for round-robin matchup and batch generation"
```

---

### Task 8: Lock File Management

**Files:**
- Create: `src/lock.ts`
- Create: `tests/lock.test.ts`

**Step 1: Write failing tests in tests/lock.test.ts**

```ts
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import { acquireLock, releaseLock } from "../src/lock.js";

describe("lock", () => {
  let testDir: string;
  let lockPath: string;

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), "openelo-lock-test-"));
    lockPath = path.join(testDir, "openelo.lock");
  });

  afterEach(() => {
    try {
      releaseLock(lockPath);
    } catch {}
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  it("should acquire a lock", () => {
    acquireLock(lockPath);
    expect(fs.existsSync(lockPath)).toBe(true);
  });

  it("should release a lock", () => {
    acquireLock(lockPath);
    releaseLock(lockPath);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it("should fail to acquire a lock if already held", () => {
    acquireLock(lockPath);
    expect(() => acquireLock(lockPath)).toThrow("Another openelo process is already running");
  });
});
```

**Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/lock.test.ts`
Expected: FAIL

**Step 3: Implement src/lock.ts**

```ts
import fs from "fs";

export function acquireLock(lockPath: string): void {
  try {
    fs.writeFileSync(lockPath, String(process.pid), { flag: "wx" });
  } catch (err: any) {
    if (err.code === "EEXIST") {
      const pid = fs.readFileSync(lockPath, "utf-8").trim();
      // Check if the process is still running
      try {
        process.kill(Number(pid), 0);
        throw new Error(
          `Another openelo process is already running (PID ${pid}). If this is stale, remove ${lockPath}.`,
        );
      } catch (killErr: any) {
        if (killErr.code === "ESRCH") {
          // Stale lock — process is gone, take over
          fs.writeFileSync(lockPath, String(process.pid));
          return;
        }
        throw new Error(
          `Another openelo process is already running (PID ${pid}). If this is stale, remove ${lockPath}.`,
        );
      }
    }
    throw err;
  }
}

export function releaseLock(lockPath: string): void {
  try {
    fs.unlinkSync(lockPath);
  } catch (err: any) {
    if (err.code !== "ENOENT") throw err;
  }
}
```

**Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/lock.test.ts`
Expected: All 3 tests PASS

**Step 5: Commit**

```bash
git add src/lock.ts tests/lock.test.ts
git commit -m "feat: add lock file management for mutual exclusion"
```

---

### Task 9: Crash Recovery

**Files:**
- Create: `src/recovery.ts`
- Create: `tests/recovery.test.ts`

**Step 1: Write failing tests in tests/recovery.test.ts**

```ts
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { getDb, initSchema, closeDb } from "../src/db.js";
import { recoverCrashedBatches } from "../src/recovery.js";

describe("recovery", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = getDb(":memory:");
    initSchema(db);

    // Set up engine, list, enrollment, matchup, and batches
    db.prepare("INSERT INTO engines (name) VALUES ('sf')").run();
    db.prepare("INSERT INTO engines (name) VALUES ('lc0')").run();
    db.prepare("INSERT INTO engine_versions (engine_id, label, binary_path) VALUES (1, '17', '/sf')").run();
    db.prepare("INSERT INTO engine_versions (engine_id, label, binary_path) VALUES (2, '30', '/lc0')").run();
    db.prepare(
      `INSERT INTO lists (name, variant, time_control, opening_book, games_per_matchup, batch_size)
       VALUES ('test', 'standard', '1+0', '/book.epd', 20, 10)`,
    ).run();
    db.prepare("INSERT INTO matchups (list_id, engine_a_version_id, engine_b_version_id, status) VALUES (1, 1, 2, 'IN_PROGRESS')").run();
    db.prepare("INSERT INTO batches (matchup_id, batch_number, status) VALUES (1, 1, 'COMPLETE')").run();
    db.prepare("INSERT INTO batches (matchup_id, batch_number, status, pgn_path) VALUES (1, 2, 'RUNNING', '/tmp/partial.pgn')").run();
  });

  afterEach(() => {
    closeDb();
  });

  it("should reset RUNNING batches to PENDING and clear their pgn_path", () => {
    const recovered = recoverCrashedBatches(db);

    expect(recovered).toBe(1);

    const batch = db.prepare("SELECT * FROM batches WHERE batch_number = 2").get() as any;
    expect(batch.status).toBe("PENDING");
    expect(batch.pgn_path).toBeNull();
  });

  it("should leave matchup status unchanged (only batches are recovered)", () => {
    recoverCrashedBatches(db);

    const matchup = db.prepare("SELECT * FROM matchups WHERE id = 1").get() as any;
    // Matchup stays IN_PROGRESS — recovery only affects batch status, not matchup status
    expect(matchup.status).toBe("IN_PROGRESS");
  });

  it("should do nothing if no RUNNING batches exist", () => {
    db.prepare("UPDATE batches SET status = 'COMPLETE' WHERE batch_number = 2").run();
    const recovered = recoverCrashedBatches(db);
    expect(recovered).toBe(0);
  });
});
```

**Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/recovery.test.ts`
Expected: FAIL

**Step 3: Implement src/recovery.ts**

```ts
import type Database from "better-sqlite3";

export function recoverCrashedBatches(db: Database.Database): number {
  const result = db
    .prepare("UPDATE batches SET status = 'PENDING', pgn_path = NULL WHERE status = 'RUNNING'")
    .run();

  return result.changes;
}
```

**Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/recovery.test.ts`
Expected: All 3 tests PASS

**Step 5: Commit**

```bash
git add src/recovery.ts tests/recovery.test.ts
git commit -m "feat: add crash recovery to reset RUNNING batches to PENDING"
```

---

### Task 10: Fastchess Command Builder + Batch Executor

**Files:**
- Create: `src/executor.ts`
- Create: `tests/executor.test.ts`

**Step 1: Write failing tests in tests/executor.test.ts**

```ts
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { getDb, initSchema, closeDb } from "../src/db.js";
import { buildFastchessArgs } from "../src/executor.js";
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

      const engineA: EngineVersion & { engine_name: string; engine_uci: Record<string, string> | null } = {
        id: 1,
        engine_id: 1,
        label: "17",
        binary_path: "/usr/bin/sf17",
        created_at: "",
        engine_name: "stockfish",
        engine_uci: { SyzygyPath: "/tb" },
      };

      const engineB: EngineVersion & { engine_name: string; engine_uci: Record<string, string> | null } = {
        id: 2,
        engine_id: 2,
        label: "0.30",
        binary_path: "/usr/bin/lc0",
        created_at: "",
        engine_name: "lc0",
        engine_uci: null,
      };

      const args = buildFastchessArgs(list, engineA, engineB, "/tmp/out.pgn");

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
        engine_name: "sf", engine_uci: null,
      };
      const engineB = {
        id: 2, engine_id: 2, label: "1", binary_path: "/lc0", created_at: "",
        engine_name: "lc0", engine_uci: null,
      };

      const args = buildFastchessArgs(list, engineA, engineB, "/tmp/out.pgn");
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
        engine_name: "sf", engine_uci: null,
      };
      const engineB = {
        id: 2, engine_id: 2, label: "1", binary_path: "/lc0", created_at: "",
        engine_name: "lc0", engine_uci: null,
      };

      const args = buildFastchessArgs(list, engineA, engineB, "/tmp/out.pgn");
      expect(args).toContain("-variant");
      expect(args).toContain("fischerandom");
    });
  });
});
```

**Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/executor.test.ts`
Expected: FAIL

**Step 3: Implement src/executor.ts**

```ts
import { spawn } from "child_process";
import type Database from "better-sqlite3";
import type { RatingList, Matchup, Batch, EngineVersion } from "./types.js";
import { getVersionById, getEngineById } from "./engine.js";
import { getMatchup, getBatchesForMatchup, isMatchupComplete, isListRoundRobinComplete } from "./scheduler.js";
import { getListById } from "./list.js";
import * as workspace from "./workspace.js";
import fs from "fs";
import path from "path";

export interface EngineInfo extends EngineVersion {
  engine_name: string;
  engine_uci: Record<string, string> | null;
}

export function getEngineInfo(db: Database.Database, versionId: number): EngineInfo {
  const version = getVersionById(db, versionId);
  const engine = getEngineById(db, version.engine_id);
  return {
    ...version,
    engine_name: engine.name,
    engine_uci: engine.uci_options,
  };
}

export function buildFastchessArgs(
  list: RatingList,
  engineA: EngineInfo,
  engineB: EngineInfo,
  pgnOutPath: string,
): string[] {
  const args: string[] = [];

  // Engine A
  args.push("-engine", `cmd=${engineA.binary_path}`, `name=${engineA.engine_name}-${engineA.label}`);
  const uciA = mergeUciOptions(engineA.engine_uci, list.common_uci);
  for (const [key, val] of Object.entries(uciA)) {
    args.push(`option.${key}=${val}`);
  }

  // Engine B
  args.push("-engine", `cmd=${engineB.binary_path}`, `name=${engineB.engine_name}-${engineB.label}`);
  const uciB = mergeUciOptions(engineB.engine_uci, list.common_uci);
  for (const [key, val] of Object.entries(uciB)) {
    args.push(`option.${key}=${val}`);
  }

  // Common settings
  args.push("-each", `tc=${list.time_control}`);

  // Use -rounds N -repeat to play 2*N games (each round = 2 games with color swap)
  // batch_size must be even (enforced at list creation)
  const rounds = list.batch_size / 2;
  args.push("-rounds", String(rounds), "-repeat");

  // Variant
  if (list.variant !== "standard") {
    const variantMap: Record<string, string> = {
      chess960: "fischerandom",
      chess324: "fischerandom",
      dfrc: "fischerandom",
    };
    args.push("-variant", variantMap[list.variant] ?? list.variant);
  }

  // Opening book
  args.push("-openings", `file=${list.opening_book}`, "format=epd", "order=random");

  // PGN output
  args.push("-pgnout", `file=${pgnOutPath}`);

  // Adjudication
  if (list.adjudication) {
    if (list.adjudication.draw) {
      const d = list.adjudication.draw;
      args.push("-draw", `movenumber=${d.move_number}`, `movecount=${d.move_count}`, `score=${d.score}`);
    }
    if (list.adjudication.resign) {
      const r = list.adjudication.resign;
      args.push("-resign", `movecount=${r.move_count}`, `score=${r.score}`);
    }
    if (list.adjudication.syzygy_path) {
      args.push("-syzygy", `path=${list.adjudication.syzygy_path}`);
    }
  }

  // Recover (for crash safety)
  args.push("-recover");

  return args;
}

// List-level common_uci overrides engine-level uci_options
function mergeUciOptions(
  engineUci: Record<string, string> | null,
  commonUci: Record<string, string> | null,
): Record<string, string> {
  return { ...(engineUci ?? {}), ...(commonUci ?? {}) };
}

// Track the active child process so SIGINT handler can wait for it
let activeChildProcess: ReturnType<typeof spawn> | null = null;

export function getActiveChildProcess(): ReturnType<typeof spawn> | null {
  return activeChildProcess;
}

export function runFastchess(args: string[]): Promise<{ success: boolean; error?: string }> {
  return new Promise((resolve) => {
    const proc = spawn("fastchess", args, { stdio: ["ignore", "pipe", "pipe"] });
    activeChildProcess = proc;
    let stderr = "";

    proc.stderr.on("data", (data) => {
      stderr += data.toString();
    });

    proc.on("close", (code) => {
      activeChildProcess = null;
      if (code === 0) {
        resolve({ success: true });
      } else {
        resolve({ success: false, error: stderr || `fastchess exited with code ${code}` });
      }
    });

    proc.on("error", (err) => {
      activeChildProcess = null;
      resolve({ success: false, error: err.message });
    });
  });
}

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

  const args = buildFastchessArgs(list, engineA, engineB, batchPgnPath);
  const result = await runFastchess(args);

  if (result.success) {
    db.prepare("UPDATE batches SET status = 'COMPLETE', pgn_path = ? WHERE id = ?").run(batchPgnPath, batch.id);
    return true;
  } else {
    // Discard partial PGN
    try {
      fs.unlinkSync(batchPgnPath);
    } catch {}
    db.prepare("UPDATE batches SET status = 'FAILED', pgn_path = NULL WHERE id = ?").run(batch.id);
    return false;
  }
}

export function consolidateMatchupPgn(
  db: Database.Database,
  matchupId: number,
  wsBase?: string,
): void {
  const matchup = getMatchup(db, matchupId);
  const list = getListById(db, matchup.list_id);
  const engineA = getEngineInfo(db, matchup.engine_a_version_id);
  const engineB = getEngineInfo(db, matchup.engine_b_version_id);
  const batches = getBatchesForMatchup(db, matchupId);

  const consolidatedName = `${engineA.engine_name}-${engineA.label}-vs-${engineB.engine_name}-${engineB.label}.pgn`;
  const consolidatedPath = path.join(workspace.getListPgnDir(list.name, wsBase), consolidatedName);

  // Concatenate all batch PGNs (synchronous — matches better-sqlite3's sync model)
  let combined = "";
  for (const batch of batches) {
    if (batch.pgn_path && fs.existsSync(batch.pgn_path)) {
      combined += fs.readFileSync(batch.pgn_path, "utf-8");
      combined += "\n";
    }
  }
  fs.writeFileSync(consolidatedPath, combined);

  // Clean up batch PGNs
  for (const batch of batches) {
    if (batch.pgn_path) {
      try {
        fs.unlinkSync(batch.pgn_path);
      } catch {}
    }
  }

  // Update matchup
  db.prepare("UPDATE matchups SET status = 'COMPLETE', pgn_path = ? WHERE id = ?").run(
    consolidatedPath,
    matchupId,
  );
}

export function archiveMatchupPgn(
  db: Database.Database,
  matchup: Matchup,
  wsBase?: string,
): void {
  if (!matchup.pgn_path) return;

  const list = getListById(db, matchup.list_id);
  const archiveDir = workspace.getListArchiveDir(list.name, wsBase);
  fs.mkdirSync(archiveDir, { recursive: true });

  const destPath = path.join(archiveDir, path.basename(matchup.pgn_path));
  try {
    fs.renameSync(matchup.pgn_path, destPath);
  } catch {}
}
```

**Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/executor.test.ts`
Expected: All 3 tests PASS

**Step 5: Commit**

```bash
git add src/executor.ts tests/executor.test.ts
git commit -m "feat: add fastchess command builder and batch execution"
```

---

### Task 11: Ordo Integration + Snapshots

**Files:**
- Create: `src/rater.ts`
- Create: `tests/rater.test.ts`

**Step 1: Write failing tests in tests/rater.test.ts**

```ts
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import fs from "fs";
import path from "path";
import os from "os";
import { getDb, initSchema, closeDb } from "../src/db.js";
import { buildOrdoArgs, createSnapshot, getLatestSnapshot, getSnapshots } from "../src/rater.js";

describe("rater", () => {
  let db: Database.Database;
  let testDir: string;

  beforeEach(() => {
    db = getDb(":memory:");
    initSchema(db);
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), "openelo-rater-test-"));

    db.prepare(
      `INSERT INTO lists (name, variant, time_control, opening_book, games_per_matchup, batch_size)
       VALUES ('test', 'standard', '1+0', '/book.epd', 100, 10)`,
    ).run();
  });

  afterEach(() => {
    closeDb();
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  it("should build ordo arguments", () => {
    const args = buildOrdoArgs("/tmp/combined.pgn", "/tmp/output");

    expect(args).toContain("-p");
    expect(args).toContain("/tmp/combined.pgn");
    expect(args).toContain("-a");
    expect(args).toContain("0.0");
  });

  it("should create and retrieve a snapshot", () => {
    const snapshotDir = path.join(testDir, "snapshot-1");
    fs.mkdirSync(snapshotDir, { recursive: true });

    const snapshot = createSnapshot(db, 1, snapshotDir);
    expect(snapshot.list_id).toBe(1);
    expect(snapshot.directory).toBe(snapshotDir);

    const latest = getLatestSnapshot(db, 1);
    expect(latest).not.toBeNull();
    expect(latest!.directory).toBe(snapshotDir);
  });

  it("should return snapshots in reverse chronological order", () => {
    const dir1 = path.join(testDir, "s1");
    const dir2 = path.join(testDir, "s2");
    fs.mkdirSync(dir1, { recursive: true });
    fs.mkdirSync(dir2, { recursive: true });

    createSnapshot(db, 1, dir1);
    createSnapshot(db, 1, dir2);

    const snapshots = getSnapshots(db, 1);
    expect(snapshots).toHaveLength(2);
    // Most recent first
    expect(snapshots[0].directory).toBe(dir2);
  });
});
```

**Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/rater.test.ts`
Expected: FAIL

**Step 3: Implement src/rater.ts**

```ts
import { spawn } from "child_process";
import type Database from "better-sqlite3";
import type { Snapshot, Matchup } from "./types.js";
import { getActiveList } from "./list.js";
import * as workspace from "./workspace.js";
import fs from "fs";
import path from "path";

export function buildOrdoArgs(combinedPgnPath: string, outputDir: string): string[] {
  return [
    "-p", combinedPgnPath,
    "-a", "0.0",
    "-W",
    "-n", "8",
    "--anchor", "first",
    "-s", "1000",
    "-U", "0,1,2,3,4,5",
    "-o", path.join(outputDir, "ratings.txt"),
    "-J", path.join(outputDir, "ratings.csv"),
    "-c", path.join(outputDir, "crosstable.txt"),
  ];
}

export function runOrdo(args: string[]): Promise<{ success: boolean; error?: string }> {
  return new Promise((resolve) => {
    const proc = spawn("ordo", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";

    proc.stderr.on("data", (data) => {
      stderr += data.toString();
    });

    proc.on("close", (code) => {
      if (code === 0) {
        resolve({ success: true });
      } else {
        resolve({ success: false, error: stderr || `ordo exited with code ${code}` });
      }
    });

    proc.on("error", (err) => {
      resolve({ success: false, error: err.message });
    });
  });
}

export async function rateList(
  db: Database.Database,
  listName: string,
  wsBase?: string,
): Promise<Snapshot | null> {
  const list = getActiveList(db, listName);

  // Get all current (non-superseded) COMPLETE matchups
  const matchups = db
    .prepare("SELECT * FROM matchups WHERE list_id = ? AND status = 'COMPLETE'")
    .all(list.id) as Matchup[];

  if (matchups.length === 0) {
    return null;
  }

  // Combine all matchup PGNs into one file
  const snapshotTimestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const snapshotDir = path.join(workspace.getListSnapshotsDir(listName, wsBase), snapshotTimestamp);
  fs.mkdirSync(snapshotDir, { recursive: true });

  const combinedPgnPath = path.join(snapshotDir, "combined.pgn");

  // Synchronous write — matches better-sqlite3's sync model and avoids race conditions
  let combined = "";
  for (const matchup of matchups) {
    if (matchup.pgn_path && fs.existsSync(matchup.pgn_path)) {
      combined += fs.readFileSync(matchup.pgn_path, "utf-8");
      combined += "\n";
    }
  }
  fs.writeFileSync(combinedPgnPath, combined);

  // Run ordo
  const ordoArgs = buildOrdoArgs(combinedPgnPath, snapshotDir);
  const result = await runOrdo(ordoArgs);

  if (!result.success) {
    console.error(`Ordo failed: ${result.error}`);
    return null;
  }

  return createSnapshot(db, list.id, snapshotDir);
}

export function createSnapshot(db: Database.Database, listId: number, directory: string): Snapshot {
  const result = db
    .prepare("INSERT INTO snapshots (list_id, directory) VALUES (?, ?)")
    .run(listId, directory);

  return db.prepare("SELECT * FROM snapshots WHERE id = ?").get(result.lastInsertRowid) as Snapshot;
}

export function getLatestSnapshot(db: Database.Database, listId: number): Snapshot | null {
  return (
    (db
      .prepare("SELECT * FROM snapshots WHERE list_id = ? ORDER BY id DESC LIMIT 1")
      .get(listId) as Snapshot | undefined) ?? null
  );
}

export function getSnapshots(db: Database.Database, listId: number): Snapshot[] {
  return db
    .prepare("SELECT * FROM snapshots WHERE list_id = ? ORDER BY id DESC")
    .all(listId) as Snapshot[];
}
```

**Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/rater.test.ts`
Expected: All 3 tests PASS

**Step 5: Commit**

```bash
git add src/rater.ts tests/rater.test.ts
git commit -m "feat: add ordo integration and snapshot management"
```

---

### Task 12: Execution Loop with Graceful Shutdown

**Files:**
- Create: `src/runner.ts`
- Modify: `src/cli.ts`

This task wires together the executor, scheduler, rater, lock, and recovery modules into the main execution loop.

**Step 1: Implement src/runner.ts**

```ts
import type Database from "better-sqlite3";
import type { Batch, Matchup } from "./types.js";
import { acquireLock, releaseLock } from "./lock.js";
import { recoverCrashedBatches } from "./recovery.js";
import {
  scheduleMatchups,
  getPendingBatches,
  getMatchup,
  getBatchesForMatchup,
  isMatchupComplete,
  isListRoundRobinComplete,
  getMatchupsForList,
} from "./scheduler.js";
import { executeBatch, consolidateMatchupPgn } from "./executor.js";
import { rateList } from "./rater.js";
import { getActiveLists, getActiveList } from "./list.js";
import { getLockPath } from "./workspace.js";
import chalk from "chalk";

let shutdownRequested = false;

export function requestShutdown(): void {
  shutdownRequested = true;
}

export function isShutdownRequested(): boolean {
  return shutdownRequested;
}

export async function runExecution(
  db: Database.Database,
  listName?: string,
  wsBase?: string,
): Promise<void> {
  const lockPath = getLockPath(wsBase);

  acquireLock(lockPath);
  shutdownRequested = false;

  // Install SIGINT handler — prevents default behavior (which would kill child process)
  const sigintHandler = () => {
    if (shutdownRequested) {
      // Second Ctrl+C — force exit
      console.log(chalk.red("\nForce shutdown."));
      releaseLock(lockPath);
      process.exit(1);
    }
    console.log(chalk.yellow("\nGraceful shutdown requested. Finishing current batch..."));
    requestShutdown();
  };
  process.on("SIGINT", sigintHandler);

  try {
    // Crash recovery
    const recovered = recoverCrashedBatches(db);
    if (recovered > 0) {
      console.log(`Recovered ${recovered} crashed batch(es).`);
    }

    // Determine which lists to process
    const lists = listName ? [getActiveList(db, listName)] : getActiveLists(db);

    for (const list of lists) {
      if (shutdownRequested) break;

      // Schedule any needed matchups
      const { matchupsCreated } = scheduleMatchups(db, list.name);
      if (matchupsCreated > 0) {
        console.log(`Scheduled ${matchupsCreated} new matchup(s) for list "${list.name}".`);
      }

      // Get active (non-superseded) matchups, process one at a time
      const matchups = getMatchupsForList(db, list.name);
      const incompleteMatchups = matchups.filter((m) => m.status !== "COMPLETE");

      if (incompleteMatchups.length === 0) {
        // Check if we need to rate (all matchups complete)
        if (matchups.length > 0 && isListRoundRobinComplete(db, list.name)) {
          console.log(`Round-robin complete for list "${list.name}". Running ordo...`);
          const snapshot = await rateList(db, list.name, wsBase);
          if (snapshot) {
            console.log(`Ratings saved to ${snapshot.directory}`);
          }
        }
        continue;
      }

      console.log(`Processing ${incompleteMatchups.length} incomplete matchup(s) for list "${list.name}"...`);

      for (const matchup of incompleteMatchups) {
        if (shutdownRequested) break;

        // Process all batches for this matchup (with retries) before moving to next
        await processMatchup(db, matchup, wsBase);

        // After matchup completes, consolidate (even during shutdown — spec requires it)
        if (isMatchupComplete(db, matchup.id)) {
          console.log(`  Matchup #${matchup.id} complete. Consolidating PGN...`);
          consolidateMatchupPgn(db, matchup.id, wsBase);
        }
      }

      // After all matchups for this list, check if round-robin is complete
      if (!shutdownRequested && isListRoundRobinComplete(db, list.name)) {
        console.log(`Round-robin complete for list "${list.name}". Running ordo...`);
        const snapshot = await rateList(db, list.name, wsBase);
        if (snapshot) {
          console.log(`Ratings saved to ${snapshot.directory}`);
        }
      }
    }
  } finally {
    process.removeListener("SIGINT", sigintHandler);
    releaseLock(lockPath);
  }
}

async function processMatchup(
  db: Database.Database,
  matchup: Matchup,
  wsBase?: string,
): Promise<void> {
  // Re-fetch pending/failed batches for this matchup until none remain
  // This handles retries: failed batches stay in the queue and get re-attempted
  while (!shutdownRequested) {
    const pendingBatches = db
      .prepare(
        "SELECT * FROM batches WHERE matchup_id = ? AND status IN ('PENDING', 'FAILED') ORDER BY batch_number",
      )
      .all(matchup.id) as Batch[];

    if (pendingBatches.length === 0) break;

    const batchTotal = db
      .prepare("SELECT COUNT(*) as count FROM batches WHERE matchup_id = ?")
      .get(matchup.id) as { count: number };

    for (const batch of pendingBatches) {
      if (shutdownRequested) return;

      console.log(
        `  Batch ${batch.batch_number}/${batchTotal.count} for matchup #${matchup.id}...`,
      );

      const success = await executeBatch(db, batch, wsBase);

      if (!success) {
        console.log(chalk.red(`  Batch ${batch.batch_number} failed. Will retry.`));
        // Break inner loop to re-fetch — the failed batch is now FAILED status
        // and will be picked up again by the while loop
        break;
      }
    }
  }
}
```

**Step 2: Add `run` and `status` commands to src/cli.ts**

```ts
import { runExecution } from "./runner.js";
import { getMatchupsForList, getPendingBatches } from "./scheduler.js";
import { getLatestSnapshot, getSnapshots } from "./rater.js";
import { recoverCrashedBatches } from "./recovery.js";

// Inside createProgram():

  program
    .command("run [list]")
    .description("Resume execution of pending batches (blocks; all lists if omitted)")
    .action(async (listName?: string) => {
      const db = getDb(getDbPath());
      initSchema(db);
      try {
        await runExecution(db, listName);
      } finally {
        closeDb();
      }
    });

  program
    .command("status [list]")
    .description("Show progress: pending/running/complete matchups")
    .action((listName?: string) => {
      const db = getDb(getDbPath());
      initSchema(db);
      try {
        const lists = listName ? [getActiveList(db, listName)] : getActiveLists(db);

        if (lists.length === 0) {
          console.log("No active rating lists.");
          return;
        }

        for (const list of lists) {
          console.log(chalk.bold(`\nList: ${list.name}`));
          const matchups = getMatchupsForList(db, list.name);
          const pending = matchups.filter((m) => m.status === "PENDING").length;
          const inProgress = matchups.filter((m) => m.status === "IN_PROGRESS").length;
          const complete = matchups.filter((m) => m.status === "COMPLETE").length;

          console.log(`  Matchups: ${complete} complete, ${inProgress} in progress, ${pending} pending (${matchups.length} total)`);

          const pendingBatches = getPendingBatches(db, list.name);
          console.log(`  Pending batches: ${pendingBatches.length}`);

          const snapshot = getLatestSnapshot(db, list.id);
          if (snapshot) {
            console.log(`  Latest snapshot: ${snapshot.timestamp}`);
          } else {
            console.log(`  No ratings available yet.`);
          }
        }
      } finally {
        closeDb();
      }
    });
```

**Step 3: Add `ratings`, `history`, and `export` commands to src/cli.ts**

```ts
// Inside createProgram():

  program
    .command("ratings <list>")
    .description("Show latest rating snapshot")
    .action((listName: string) => {
      const db = getDb(getDbPath());
      initSchema(db);
      try {
        const list = getActiveList(db, listName);
        const snapshot = getLatestSnapshot(db, list.id);
        if (!snapshot) {
          console.log("No ratings available. The round-robin must be fully complete first.");
          return;
        }

        // Display ratings file
        const ratingsPath = path.join(snapshot.directory, "ratings.txt");
        if (fs.existsSync(ratingsPath)) {
          console.log(fs.readFileSync(ratingsPath, "utf-8"));
        } else {
          console.log(`Snapshot at ${snapshot.directory}`);
        }
      } finally {
        closeDb();
      }
    });

  program
    .command("history <list>")
    .description("Show historical rating snapshots")
    .action((listName: string) => {
      const db = getDb(getDbPath());
      initSchema(db);
      try {
        const list = getActiveList(db, listName);
        const snapshots = getSnapshots(db, list.id);
        if (snapshots.length === 0) {
          console.log("No snapshots available.");
          return;
        }

        const table = new Table({ head: ["#", "Timestamp", "Directory"] });
        snapshots.forEach((s, i) => {
          table.push([String(i + 1), s.timestamp, s.directory]);
        });
        console.log(table.toString());
      } finally {
        closeDb();
      }
    });

  program
    .command("export <list>")
    .description("Export PGNs, ratings CSV, cross-table")
    .action((listName: string) => {
      const db = getDb(getDbPath());
      initSchema(db);
      try {
        const list = getActiveList(db, listName);
        const snapshot = getLatestSnapshot(db, list.id);

        console.log(chalk.bold("Export paths:"));
        console.log(`  PGN directory:   ${workspace.getListPgnDir(listName)}`);
        if (snapshot) {
          console.log(`  Latest snapshot: ${snapshot.directory}`);
          const csvPath = path.join(snapshot.directory, "ratings.csv");
          if (fs.existsSync(csvPath)) {
            console.log(`  Ratings CSV:     ${csvPath}`);
          }
          const crossPath = path.join(snapshot.directory, "crosstable.txt");
          if (fs.existsSync(crossPath)) {
            console.log(`  Cross-table:     ${crossPath}`);
          }
        } else {
          console.log("  No snapshots available yet.");
        }
      } finally {
        closeDb();
      }
    });
```

Add these imports at the top of `src/cli.ts`:
```ts
import fs from "fs";
import path from "path";
import * as workspace from "./workspace.js";
```

**Step 4: Verify build compiles**

Run: `npx tsup`
Expected: Build succeeds

**Step 5: Commit**

```bash
git add src/runner.ts src/cli.ts
git commit -m "feat: add execution loop with graceful shutdown, status, ratings, history, export commands"
```

---

### Task 13: Version Replacement + Auto-Execution Flows

This task wires together the version replacement flow (when `engine add` adds a new version to an already-enrolled engine) and the auto-execution that happens on `enroll` and `drop`.

**Files:**
- Modify: `src/enrollment.ts`
- Modify: `src/cli.ts`
- Create: `tests/integration.test.ts`

**Step 1: Add supersession + re-rate helpers to src/enrollment.ts**

Add these functions:

```ts
import { supersedeMatchupsForEngine, scheduleMatchups } from "./scheduler.js";
import { archiveMatchupPgn } from "./executor.js";
import { rateList } from "./rater.js";
import { getListById, getActiveList, getActiveLists } from "./list.js";
import type { RatingList } from "./types.js";

export function performVersionReplacement(
  db: Database.Database,
  engineName: string,
  listName: string,
  newVersionLabel?: string,
  wsBase?: string,
): void {
  const engine = getEngine(db, engineName);
  const list = getActiveList(db, listName);

  const enrollment = db
    .prepare("SELECT * FROM enrollments WHERE list_id = ? AND engine_id = ?")
    .get(list.id, engine.id) as Enrollment | undefined;

  if (!enrollment) return;

  const oldVersionId = enrollment.version_id;

  const newVersion = newVersionLabel
    ? getVersion(db, engineName, newVersionLabel)
    : getLatestVersion(db, engineName);

  if (!newVersion || newVersion.id === oldVersionId) return;

  // Supersede old matchups
  const superseded = supersedeMatchupsForEngine(db, list.id, oldVersionId);
  for (const matchup of superseded) {
    archiveMatchupPgn(db, matchup, wsBase);
  }

  // Update enrollment to new version
  db.prepare("UPDATE enrollments SET version_id = ? WHERE id = ?").run(newVersion.id, enrollment.id);
}

export function performDrop(
  db: Database.Database,
  engineName: string,
  listName: string,
  wsBase?: string,
): void {
  const engine = getEngine(db, engineName);
  const list = getActiveList(db, listName);

  const enrollment = db
    .prepare("SELECT * FROM enrollments WHERE list_id = ? AND engine_id = ?")
    .get(list.id, engine.id) as Enrollment | undefined;

  if (!enrollment) {
    throw new Error(`Engine "${engineName}" is not enrolled in list "${listName}".`);
  }

  // Supersede all matchups involving this engine
  const superseded = supersedeMatchupsForEngine(db, list.id, enrollment.version_id);
  for (const matchup of superseded) {
    archiveMatchupPgn(db, matchup, wsBase);
  }

  // Remove enrollment
  db.prepare("DELETE FROM enrollments WHERE id = ?").run(enrollment.id);
}

export function getListsWithEngine(db: Database.Database, engineName: string): RatingList[] {
  const engine = getEngine(db, engineName);
  const rows = db
    .prepare(
      `SELECT l.* FROM lists l
       JOIN enrollments e ON l.id = e.list_id
       WHERE e.engine_id = ? AND l.deleted_at IS NULL`,
    )
    .all(engine.id) as RatingList[];
  return rows;
}
```

**Step 2: Update the `enroll`, `drop`, and `engine add` commands in src/cli.ts**

**Replace** the Task 4 `engine add` handler entirely with this async version:

```ts
  engine
    .command("add <name> <path>")
    .requiredOption("--version <label>", "Version label")
    .option("--uci <options...>", "Engine-specific UCI options as Key=Value pairs")
    .description("Register an engine with a version (or add a version to existing engine)")
    .action(async (name: string, binaryPath: string, opts: { version: string; uci?: string[] }) => {
      const db = getDb(getDbPath());
      initSchema(db);
      try {
        const uciOptions = parseUciFlags(opts.uci);
        const existing = db.prepare("SELECT * FROM engines WHERE name = ?").get(name);
        if (existing) {
          addVersion(db, name, binaryPath, opts.version);
          if (uciOptions) setEngineUciOptions(db, name, uciOptions);
          console.log(`Added version "${opts.version}" to engine "${name}".`);

          // Trigger version replacement on all lists
          const enrolledLists = getListsWithEngine(db, name);
          if (enrolledLists.length > 0) {
            console.log(`Triggering version replacement on ${enrolledLists.length} list(s)...`);
            for (const list of enrolledLists) {
              performVersionReplacement(db, name, list.name, opts.version);
            }
            await runExecution(db);
          }
        } else {
          addEngine(db, name, binaryPath, opts.version, uciOptions ?? undefined);
          console.log(`Registered engine "${name}" with version "${opts.version}".`);
        }
      } finally {
        closeDb();
      }
    });
```

Update the `enroll` command to auto-execute:

```ts
  program
    .command("enroll <engine> <list>")
    .option("--version <v>", "Specific version to enroll")
    .description("Add engine to a rating list (blocks, auto-runs)")
    .action(async (engineName: string, listName: string, opts: { version?: string }) => {
      const db = getDb(getDbPath());
      initSchema(db);
      try {
        const result = enrollEngine(db, engineName, listName, opts.version);
        if (result.version_changed) {
          console.log(`Updating "${engineName}" to new version on list "${listName}".`);
          performVersionReplacement(db, engineName, listName, opts.version);
          await runExecution(db, listName);
        } else if (result.version_changed === false) {
          console.log(`"${engineName}" is already enrolled at the same version. No changes.`);
        } else {
          console.log(`Enrolled "${engineName}" in list "${listName}".`);
          await runExecution(db, listName);
        }
      } finally {
        closeDb();
      }
    });
```

Update the `drop` command to supersede + re-rate:

```ts
  program
    .command("drop <engine> <list>")
    .description("Remove engine from a rating list (supersedes matchups + re-rates)")
    .action(async (engineName: string, listName: string) => {
      const db = getDb(getDbPath());
      initSchema(db);
      try {
        performDrop(db, engineName, listName);
        console.log(`Dropped "${engineName}" from list "${listName}".`);

        // Re-rate with remaining engines
        const snapshot = await rateList(db, listName);
        if (snapshot) {
          console.log(`Ratings updated. Snapshot saved to ${snapshot.directory}`);
        }
      } finally {
        closeDb();
      }
    });
```

**Replace** the existing `enrollment.js` and `engine.js` import lines at the top of `src/cli.ts` with these (the engine import merges Task 4 + Task 5 exports; the enrollment import replaces Task 6's):
```ts
import { enrollEngine, performVersionReplacement, performDrop, getListsWithEngine } from "./enrollment.js";
import { addEngine, addVersion, listEngines, getEngine, getEngineById, getVersions, removeEngine, setEngineUciOptions } from "./engine.js";
import { runExecution } from "./runner.js";
import { rateList, getLatestSnapshot, getSnapshots } from "./rater.js";
```

**Step 3: Write integration test in tests/integration.test.ts**

```ts
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { getDb, initSchema, closeDb } from "../src/db.js";
import { addEngine, addVersion } from "../src/engine.js";
import { createList } from "../src/list.js";
import { enrollEngine, performVersionReplacement, performDrop } from "../src/enrollment.js";
import { scheduleMatchups, getMatchupsForList } from "../src/scheduler.js";

describe("integration: version replacement", () => {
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
    enrollEngine(db, "stockfish", "bullet");
    enrollEngine(db, "lc0", "bullet");
    scheduleMatchups(db, "bullet");
  });

  afterEach(() => {
    closeDb();
  });

  it("should supersede old matchups and schedule new ones on version replacement", () => {
    // Complete all matchups first (simulate)
    db.prepare("UPDATE matchups SET status = 'COMPLETE'").run();
    db.prepare("UPDATE batches SET status = 'COMPLETE'").run();

    // Add new version
    addVersion(db, "stockfish", "/usr/bin/sf18", "18");
    performVersionReplacement(db, "stockfish", "bullet", "18");
    scheduleMatchups(db, "bullet");

    const allMatchups = getMatchupsForList(db, "bullet", true);
    const superseded = allMatchups.filter((m) => m.status === "SUPERSEDED");
    const active = allMatchups.filter((m) => m.status !== "SUPERSEDED");

    expect(superseded.length).toBe(1); // Old sf17 vs lc0
    expect(active.length).toBe(1); // New sf18 vs lc0
  });

  it("should supersede matchups on drop", () => {
    db.prepare("UPDATE matchups SET status = 'COMPLETE'").run();
    db.prepare("UPDATE batches SET status = 'COMPLETE'").run();

    performDrop(db, "stockfish", "bullet");

    const allMatchups = getMatchupsForList(db, "bullet", true);
    const superseded = allMatchups.filter((m) => m.status === "SUPERSEDED");
    expect(superseded.length).toBe(1);

    // Enrollment should be removed
    const enrollments = db.prepare("SELECT * FROM enrollments WHERE list_id = 1").all();
    expect(enrollments).toHaveLength(1); // Only lc0 remains
  });
});
```

**Step 4: Run integration tests**

Run: `npx vitest run tests/integration.test.ts`
Expected: All 2 tests PASS

**Step 5: Run full test suite**

Run: `npx vitest run`
Expected: All tests PASS

**Step 6: Commit**

```bash
git add src/enrollment.ts src/cli.ts tests/integration.test.ts
git commit -m "feat: add version replacement, auto-execution on enroll/drop, and integration tests"
```

---

### Task 14: Final CLI Polish + Build Verification

**Files:**
- Modify: `src/cli.ts` (ensure all imports are clean and commands registered)
- Modify: `src/index.ts`

**Step 1: Ensure src/index.ts handles async commands**

```ts
import { createProgram } from "./cli.js";

const program = createProgram();
program.parseAsync().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
```

**Step 2: Verify full build compiles**

Run: `npx tsup`
Expected: Build succeeds with no errors

**Step 3: Run full test suite**

Run: `npx vitest run`
Expected: All tests PASS

**Step 4: Verify CLI help output**

Run: `npx tsx src/index.ts --help`
Expected: Shows all subcommands: init, engine, list, enroll, drop, run, status, ratings, history, export

Run: `npx tsx src/index.ts engine --help`
Expected: Shows engine subcommands: add, list, versions, remove

Run: `npx tsx src/index.ts list --help`
Expected: Shows list subcommands: create, show, remove

**Step 5: Commit**

```bash
git add src/index.ts
git commit -m "chore: finalize CLI entry point with async error handling"
```

**Step 6: Create final summary commit (optional)**

Run all tests one final time:
```bash
npx vitest run
npx tsup
```

---

## Summary of All Tasks

| Task | Description | Key Files |
|------|-------------|-----------|
| 1 | Project scaffolding | package.json, tsconfig.json, src/index.ts, src/cli.ts |
| 2 | Types + database schema | src/types.ts, src/db.ts |
| 3 | Workspace management + init | src/workspace.ts |
| 4 | Engine management | src/engine.ts |
| 5 | Rating list management | src/list.ts |
| 6 | Enrollment + drop | src/enrollment.ts |
| 7 | Scheduler (matchups + batches) | src/scheduler.ts |
| 8 | Lock file | src/lock.ts |
| 9 | Crash recovery | src/recovery.ts |
| 10 | Fastchess command builder + executor | src/executor.ts |
| 11 | Ordo integration + snapshots | src/rater.ts |
| 12 | Execution loop + graceful shutdown | src/runner.ts |
| 13 | Version replacement + auto-execution | src/enrollment.ts, src/cli.ts |
| 14 | Final polish + build verification | src/index.ts |

## Dependencies Between Tasks

```
Task 1 (scaffolding)
  └─> Task 2 (types + db)
       ├─> Task 3 (workspace + init)
       ├─> Task 4 (engine) ──────────────────────┐
       └─> Task 5 (list) ───────────────────────┐ │
            └─> Task 6 (enrollment) ────────────┤ │
                 └─> Task 7 (scheduler) ────────┤ │
                      ├─> Task 8 (lock) ────────┤ │
                      ├─> Task 9 (recovery) ────┤ │
                      ├─> Task 10 (executor) ───┤ │
                      └─> Task 11 (rater) ──────┘ │
                           └─> Task 12 (runner) ──┘
                                └─> Task 13 (version replacement)
                                     └─> Task 14 (polish)
```

Tasks 1-3 are strictly sequential. Tasks 4-5 can be done in parallel after Task 2. Tasks 7-11 can be partially parallelized. Tasks 12-14 are sequential after all prior tasks.
