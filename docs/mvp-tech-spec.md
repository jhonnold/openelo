# openelo — Product Requirements Document

## Overview

openelo is a CLI tool that automates the management of chess engine rating lists built on [fastchess](https://github.com/Disservin/fastchess) (match execution) and [ordo](https://github.com/michiguel/Ordo) (rating calculation). It eliminates the manual glue work of scheduling matches, collecting PGNs, and producing ratings.

**Target user**: Personal tool for managing engine rating lists, with a future path toward distributed execution across hosts and web-based publishing.

**Tech stack**: TypeScript/Node, SQLite (Postgres later).

**Workspace**: Always `~/.openelo/`. Single global workspace.

**External dependencies**: `fastchess` and `ordo` must be available on PATH.

---

## Data Model

### Engine

A chess engine identity with multiple versions over time.

| Field | Description |
|-------|-------------|
| name | Unique engine identity (e.g., "stockfish") |
| versions[] | Ordered list of versions, each with a user-provided label and binary path |
| uci_options | Engine-specific UCI options (per-engine, not per-version) |

- Adding a new version to an engine automatically triggers the version replacement flow on **every list** where that engine is enrolled.
- An engine cannot be removed while enrolled in any list. Drop it from all lists first.
- Version labels must be unique per engine. Duplicate labels are rejected.

### Rating List

A named, **immutable** tournament context defining match parameters. Each list maintains its own independent round-robin. Configuration cannot be changed after creation — if parameters need to change, create a new list.

| Field | Description |
|-------|-------------|
| name | Unique list identifier |
| variant | Game variant: standard, chess324, chess960, dfrc |
| time_control | Time control string (e.g., "10+0.1") |
| opening_book | Path to the opening book file |
| common_uci | Shared UCI options for all engines on this list (Threads, Hash, etc.) |
| adjudication | Draw, resign, and syzygy tablebase adjudication settings |
| games_per_matchup | Fixed number of games per matchup |
| batch_size | Games per batch (e.g., 10) |
| engines[] | Enrolled engines, each pinned to a specific version |

- Removing a list is a **soft delete** — the list is removed from active management but all PGN files and snapshots are preserved on disk. DB records are soft-deleted.
- **games_per_matchup must be evenly divisible by batch_size.** This is enforced at list creation time.
- **UCI option precedence**: List-level common_uci options always override engine-level uci_options when there is a conflict. The list defines the hardware context; engine options are for engine-specific parameters the list doesn't define.

### Matchup

A pairing of two engines within a rating list.

| Field | Description |
|-------|-------------|
| list | Parent rating list |
| engine_a | First engine (+ version) |
| engine_b | Second engine (+ version) |
| status | PENDING, IN_PROGRESS, COMPLETE, SUPERSEDED |
| batches[] | Child batch records |
| pgn_path | Path to consolidated matchup PGN (set when COMPLETE) |

### Batch

The atomic unit of work — a small run of N games between two engines.

| Field | Description |
|-------|-------------|
| matchup | Parent matchup |
| batch_number | Ordinal within the matchup |
| status | PENDING, RUNNING, COMPLETE, FAILED |
| pgn_path | Path to batch PGN (temporary, cleaned up after consolidation) |

### Snapshot

A point-in-time capture of all ordo outputs for a rating list.

| Field | Description |
|-------|-------------|
| list | Parent rating list |
| timestamp | When the snapshot was produced |
| directory | Path to the snapshot directory containing all ordo output files (ratings, cross-table, etc.) |

---

## Pipeline

When an engine is enrolled or a new version is registered, matchups are scheduled automatically. The user then runs `openelo run` to execute them.

### Step 1: Schedule

Compute the required matchups for a complete round-robin within the list. Diff against existing completed matchups to find gaps. For each missing or incomplete matchup, generate the required number of batches.

Example: 1000 games per matchup, batch size 10 = 100 batches per matchup.

### Step 2: Execute

Process the batch queue. Fastchess runs with concurrency based on available system threads (auto-detected or set via `--concurrency`). When running with concurrency > 1, time controls are scaled up based on NPS benchmarking to compensate for CPU contention. For each batch:

1. Build the fastchess command from the rating list config + engine configs
2. Run fastchess as a child process
3. **On success**: Store the batch PGN, mark batch COMPLETE
4. **On failure**: Discard any partial PGN, mark batch FAILED, re-queue for retry (unlimited retries)

When all batches for a matchup complete:
- Concatenate batch PGNs into a single consolidated matchup PGN
- Clean up individual batch PGN files
- Mark matchup COMPLETE

### Step 3: Rate

After all matchups for a rating list are complete (full round-robin satisfied):

1. Combine all current matchup PGNs into a single file
2. Run ordo to produce ratings
3. Save all ordo output files as a new snapshot

`openelo ratings <list>` displays the latest existing snapshot. It does **not** run ordo on partial data. Ratings are only produced when the round-robin is fully complete. If no snapshot exists yet, the command reports that no ratings are available.

### Execution Model

The CLI uses a **non-blocking model** for most commands. Commands like `openelo enroll` and `openelo engine add` schedule matchups and return immediately — they do not auto-execute batches. The user must run `openelo run` separately to execute pending work.

`openelo run` is the only blocking command. It processes all pending batches and blocks the terminal until complete. Ctrl+C (SIGINT) triggers graceful shutdown: finish the current batch, consolidate if a matchup just completed, then exit. Running `openelo run` again resumes any remaining queued work.

There is no background daemon, forked process, or `openelo stop` command.

**Mutual exclusion**: Execution commands acquire a lock file (`~/.openelo/openelo.lock`). If a second CLI invocation attempts an execution command while one is already running, it exits with an error.

### Crash Recovery

On startup, any batch in RUNNING state is reset to PENDING and its partial PGN is discarded. This handles hard crashes and power loss where graceful shutdown did not occur.

### Execution Order

When there are pending batches across multiple lists, execution proceeds **one list at a time**. All matchups for a list are completed and rated before moving to the next list. Within a list, matchups are processed one at a time (all batches for a matchup, then the next matchup).

### Version Replacement Flow

When a new version of an already-enrolled engine is registered:

1. Triggered automatically on **all lists** where the engine is enrolled
2. All existing matchups involving that engine are marked **SUPERSEDED** — their PGNs are moved to an archive directory
3. New matchups are created for the new version vs. every other enrolled engine
4. Batches are generated and the user is prompted to run `openelo run` to execute them
5. Once all new matchups for a list complete (during `openelo run`), ordo is re-run with only current matchup PGNs

### Drop Flow

When an engine is dropped from a list (`openelo drop`):

1. All matchups involving that engine on the list are marked **SUPERSEDED** — their PGNs are archived
2. Ordo is re-run with the remaining current matchup PGNs to produce an updated snapshot

### State Machine

```
Matchup:  PENDING -> IN_PROGRESS -> COMPLETE

          Any state -> SUPERSEDED (when engine version is replaced or engine is dropped)

Batch:    PENDING -> RUNNING -> COMPLETE
                       |
                    FAILED -> (retry) -> RUNNING

          RUNNING -> PENDING (on crash recovery)
```

---

## CLI Interface

```
openelo init                                          # Initialize workspace (DB, directories)

# Engine management
openelo engine add <name> <path> --version <label>    # Register engine + version (subsequent calls add versions)
openelo engine list                                   # List all engines
openelo engine versions <name>                        # Show all versions of an engine
openelo engine remove <name>                          # Remove an engine (blocked if enrolled in any list)

# Rating list management
openelo list create <name>                            # Create a rating list (interactive prompts for config)
openelo list show <name>                              # Show config, enrollments, completion status
openelo list remove <name>                            # Soft-delete a rating list (preserves all data on disk)

# Enrollment
openelo enroll <engine> <list> [--version <v>]        # Add engine to a list (schedules matchups)
openelo drop <engine> <list>                          # Remove engine from a list (supersedes + re-rates)

# Execution & status
openelo status [<list>]                               # Progress: pending/running/complete matchups (all lists if omitted)
openelo run [<list>] [--concurrency <n>]              # Execute pending batches (blocks; all lists if omitted)

# Results
openelo rate <list>                                   # Force (re)run ordo rating calculation
openelo ratings <list>                                # Show latest rating snapshot
openelo history <list>                                # Show historical rating snapshots
openelo export <list>                                 # Export PGNs, ratings CSV, cross-table
```

### Enrollment behavior

- `openelo enroll stockfish mylist` — enrolls the latest version of "stockfish"
- `openelo enroll stockfish mylist --version "17"` — enrolls a specific version
- If "stockfish" is already enrolled at the same version, this is a no-op
- If "stockfish" is already enrolled at a different version, this triggers the version replacement flow

### Version registration behavior

- `openelo engine add stockfish ./path/to/sf17 --version "17"` — if "stockfish" doesn't exist, creates engine + first version
- If "stockfish" already exists, adds a new version — this automatically triggers version replacement on all lists where stockfish is enrolled and schedules new matchups (run `openelo run` to execute)
- If the version label already exists for that engine, the command is rejected

### Graceful shutdown

Ctrl+C (SIGINT) is the only shutdown mechanism. On receipt:

1. Allow the current fastchess batch to finish
2. If the completed batch was the last for its matchup, consolidate the matchup PGN
3. Persist all state to the DB
4. Release the lock file
5. Exit cleanly with no orphaned child processes

---

## Storage & File Layout

### Database (SQLite)

All structured state: engine registry, list configs, enrollments, matchups, batches, snapshots. WAL mode for crash safety.

### File System

```
~/.openelo/
  openelo.db
  openelo.lock                                             # Execution lock file
  pgn/
    <list>/
      <engineA>-<versionA>-vs-<engineB>-<versionB>.pgn    # Consolidated matchup PGN
      archive/
        <engineA>-<versionA>-vs-<engineB>-<versionB>.pgn  # Superseded matchup PGNs
      batches/
        <matchup-id>-batch-001.pgn                         # Temporary, cleaned up after consolidation
        <matchup-id>-batch-002.pgn
  snapshots/
    <list>/
      <timestamp>/                                         # Snapshot directory
        ratings.txt                                        # Ordo verbose output
        ratings.csv                                        # Ordo rating list (CSV)
        crosstable.txt                                     # Ordo cross-table
```

Engine binaries are not copied — the DB stores the user-provided path.

---

## Non-Functional Requirements

| Requirement | Detail |
|-------------|--------|
| **Reliability** | Crash/power loss must never corrupt state. Batch PGNs are recorded in the DB only after fully written to disk. SQLite WAL mode. RUNNING batches reset to PENDING on recovery. |
| **Idempotency** | Re-running enrollment or execution commands is safe. No duplicate work. |
| **Graceful shutdown** | Ctrl+C waits for the current batch, consolidates if needed, releases lock, exits cleanly. No orphaned fastchess processes. |
| **Mutual exclusion** | Lock file prevents concurrent execution. Only one CLI process may execute batches at a time. |
| **Observability** | `openelo status` provides a clear picture of queue depth, running work, and completion across all lists. |
| **Immutability** | Rating list configuration is immutable after creation. Changes require creating a new list. |

---

## Explicit Non-Goals (MVP)

- No web UI or web publishing
- No distributed execution across hosts
- No distributed concurrent execution across hosts (local concurrency is supported via `--concurrency`)
- No SPRT or adaptive game counts
- No opening book management (fastchess owns this)
- No automatic engine discovery or UCI probing

---

## Future Roadmap

These features are out of scope for MVP but the architecture should not preclude them.

| Phase | Feature | Design consideration |
|-------|---------|---------------------|
| 1 | **Web publishing** | Static site or API serving ratings, cross-tables, PGN downloads, historical snapshots. Full transparency: match configs, game counts, all artifacts. |
| 2 | **Distributed workers** | Batches become jobs dispatched to remote hosts. The batch abstraction already supports this — each batch is self-contained with all info needed to execute independently. |
| 3 | **Web management UI** | Full CRUD for engines, lists, enrollments via browser. |
| 4 | **Distributed concurrent execution** | Batches dispatched to multiple machines in parallel. |

**Key architectural invariant**: The batch is the unit of distribution. Each batch contains everything needed to execute independently (engine configs, UCI options, opening book, TC, game count). The transition from local sequential to distributed parallel execution is a transport layer change, not a restructuring.
