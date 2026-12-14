# Implementation Plan: FRI-3 — Task store and task rules

## Executive Summary
This plan builds Friday's memory: a small database file on Mike's Mac that records every task, every agent run, every outward action, the "already handled" markers the jobs use, and whether the engine is paused or stopped. It also builds the rules every task follows. Each task gets a readable name. A job never opens a second task for the same MR. A closed task never reopens. A parent closes itself when its last child closes, and cancelling a parent cancels its open children. A task shows Mike one item however many questions it has, and its cost is the total of its runs. Later items (the scheduler, the run launcher, the action gate, the API and the MCP server) all read and write through this one store.

## Spec Context
02 FR-2 to FR-9 define the task record, names, the one-open-task rule, statuses, run records and the parent, cancel and escalation rules. 02 FR-23 adds the `approved` flag. 01 Reliability needs a store that survives a crash, and 01 Cost needs each run's cost recorded on its task. The store also holds what FRI-6 (action log, 03 FR-14), FRI-11 and the jobs (handled markers, 05 FR-5, FR-17, FR-19) and FRI-12 (persisted Pause or Stop, 02 FR-15; interrupted runs, 02 FR-19) need.

Catalog item: FRI-3 — Task store and task rules
Specification section: 02 Data Model (FR-2 to FR-6), Task Rules (FR-7 to FR-9), FR-23 (approved flag), Data Requirements; 01 Non-Functional Requirements (Reliability, Cost); 03 FR-14 (log storage only)
Acceptance criteria addressed: 02 AC-1 — One open task per ref, 02 AC-2 — Parent closes with children, 02 AC-3 — Cancel cascades

Constraints observed:
- 06 DO-NOT-2 (no second copy of job settings in the store): no table or column holds `enabled`, `mode`, `schedule`, `timezone`, `model`, `budget_usd` or `options`. Runs do not store their mode: a dry-run shows as `would` in the action log. `engine_state` holds only the Pause, Stop and usage-pause state, which is engine state (02 FR-15, FR-17), not job settings. A test checks the schema's column names.
- 01 DO-NOT-6: the store holds no token. Fixtures use placeholder refs and made-up session ids.
- 01 DO-NOT-1 to DO-NOT-5, DO-NOT-7, DO-NOT-8; 06 DO-NOT-1: not touched. The store calls no GitLab endpoint, starts no agent, adds no UI and installs nothing. The `actions` table allows only the nine 03 FR-11 action names, so it cannot record a merge, approve or close.

## Dependencies
- **Blocked by**: FRI-1. Uses `dbPath()`, `ensureDir()`, `tempRoot()`/`restoreRoot()`, `createLogger()`, the lint rules and the repo scan. Also uses the FRI-2 contract types (`JobKey`, `TaskStatus`, `CreatedBy`, `Host`, `OutwardAction`, `ActionResult`) from `engine/src/api/contract.ts`, and its `TaskHandle` pattern `^tk_[a-z2-7]{16}$`. If FRI-2 is not built yet, build it first (FRI-2 and FRI-3 are both blocked only by FRI-1).
- **Blocks**: FRI-6, FRI-8, FRI-10, FRI-11 (and FRI-12, FRI-13, FRI-14 through them).
- **Uses**: `better-sqlite3` ^12.6.2 (new runtime dependency, the POC's driver), `@types/better-sqlite3` ^7.6.13 (dev), `node:crypto`.
- **POC sources reused**: the `Store` constructor's WAL and busy-timeout pattern (`plugins/friday/src/store.ts:114-119`); `runs` columns (`store.ts:8-20`); `handled` keys (`store.ts:21-26`, `177-182`); `actions` and `countActions`, where dry-run never uses up live limits (`store.ts:27-38`, `185-203`; test `test/core.test.ts:48-54`). Dropped: `escalations`, `modes`, `schedules`, `quickwins`, the `ALTER TABLE` block (`store.ts:39-63`, `120-125`, `257+`). The POC dedupes only open escalations on process, project, MR and subject (`src/inbox.ts:68-69`). v1 replaces that with a database index.

## File Changes

### New Files
- `engine/src/store/schema.ts`: `MIGRATIONS`, the ordered schema SQL.
- `engine/src/store/db.ts`: `openDatabase()`, pragmas, migration runner, file mode.
- `engine/src/store/types.ts`: record and input types.
- `engine/src/store/errors.ts`: store error classes.
- `engine/src/store/naming.ts`: task names, short refs, handles, text limits.
- `engine/src/store/tasks.ts`: `TaskStore`, all task rules.
- `engine/src/store/runs.ts`: `RunLog`, run records and cost roll-up.
- `engine/src/store/records.ts`: `ActionLog`, `HandledMarkers`, `EngineStateStore`.
- `engine/src/store/index.ts`: `openStore()` and the `Store` facade. Re-exports the types and errors.
- `engine/test/support/store.ts`: `testStore()` helper with a fixed clock.
- `engine/test/store/naming.test.ts`, `db.test.ts`, `tasks.test.ts`, `task-tree.test.ts`, `runs.test.ts`, `records.test.ts`.

### Modified Files
- `engine/package.json` and the lockfile: add `better-sqlite3` to `dependencies` and `@types/better-sqlite3` to `devDependencies`.

## Implementation Details

### Database and migrations

**File**: `engine/src/store/db.ts`

```typescript
import Database from 'better-sqlite3';
export type Db = Database.Database;
export function openDatabase(file: string): Db;
```

- `ensureDir(path.dirname(file))`, then `new Database(file)`, then `fs.chmodSync(file, 0o600)`.
- Pragmas: `journal_mode = WAL`, `synchronous = FULL` (01 Reliability: a committed task survives power loss), `busy_timeout = 5000`, `foreign_keys = ON`.
- Migrations: `PRAGMA user_version` holds the count applied. Each pending entry of `MIGRATIONS` runs in its own transaction, and then `user_version` is set to its index + 1. If `user_version > MIGRATIONS.length`, it throws `StoreTooNewError` naming the file and both numbers. Later items add schema by appending a migration, never by editing an earlier one.
- Only the engine process opens the database. The app, `friday` and `friday mcp` go through the engine API (FRI-2).

**File**: `engine/src/store/schema.ts`: `export const MIGRATIONS: readonly string[]`. Migration 1:

```sql
CREATE TABLE tasks (
  id INTEGER PRIMARY KEY,
  handle TEXT NOT NULL UNIQUE CHECK (handle GLOB 'tk_[a-z2-7]*' AND length(handle) = 19),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  job TEXT NOT NULL CHECK (job IN ('reviews','mr-comments','pipelines','rebases','ad-hoc')),
  ref TEXT NOT NULL CHECK (length(ref) BETWEEN 1 AND 300),
  parent_id INTEGER REFERENCES tasks(id),
  status TEXT NOT NULL CHECK (status IN ('new','in progress','needs feedback','done-auto','done','cancelled')),
  description TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 4000),
  notes TEXT NOT NULL DEFAULT '' CHECK (length(notes) <= 32000),
  prompt TEXT NOT NULL DEFAULT '' CHECK (length(CAST(prompt AS BLOB)) <= 1048576),
  created_by TEXT NOT NULL CHECK (created_by IN ('job','mike','agent')),
  approved INTEGER NOT NULL CHECK (approved IN (0,1)),
  cost_usd REAL NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  closed_at TEXT,
  CHECK ((status IN ('done-auto','done','cancelled')) = (closed_at IS NOT NULL))
);
CREATE UNIQUE INDEX tasks_one_open_per_job_ref ON tasks(job, ref) WHERE parent_id IS NULL AND closed_at IS NULL;
CREATE INDEX tasks_parent ON tasks(parent_id);
CREATE INDEX tasks_status_updated ON tasks(status, updated_at);
CREATE INDEX tasks_closed ON tasks(status, closed_at);
CREATE TRIGGER tasks_closed_never_reopens BEFORE UPDATE OF status, closed_at ON tasks
  WHEN OLD.closed_at IS NOT NULL AND (NEW.status IS NOT OLD.status OR NEW.closed_at IS NOT OLD.closed_at)
  BEGIN SELECT RAISE(ABORT, 'a closed task never reopens'); END;

CREATE TABLE runs (
  id INTEGER PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  host TEXT NOT NULL CHECK (host IN ('mac','bartleby')),
  folder TEXT NOT NULL CHECK (length(folder) > 0),
  session_id TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  cost_usd REAL CHECK (cost_usd IS NULL OR cost_usd >= 0),
  outcome TEXT CHECK (outcome IN ('reported','no_report','budget_cap','usage_limit','stopped','interrupted','failed')),
  outcome_detail TEXT,
  job_commit TEXT NOT NULL CHECK (length(job_commit) BETWEEN 7 AND 64),
  job_folder_dirty INTEGER NOT NULL CHECK (job_folder_dirty IN (0,1)),
  is_retry INTEGER NOT NULL DEFAULT 0 CHECK (is_retry IN (0,1)),
  CHECK ((ended_at IS NULL) = (outcome IS NULL))
);
CREATE UNIQUE INDEX runs_one_open_per_task ON runs(task_id) WHERE ended_at IS NULL;
CREATE INDEX runs_task ON runs(task_id, started_at);

CREATE TABLE actions (
  id INTEGER PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  run_id INTEGER REFERENCES runs(id),
  job TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('reply_to_thread','resolve_thread','award_emoji','post_review_note',
    'post_mr_comment','retry_job','rebase_mr','push_branch','force_push_branch')),
  target TEXT NOT NULL CHECK (length(target) > 0),
  scope TEXT,
  result TEXT NOT NULL CHECK (result IN ('done','would','refused')),
  reason TEXT,
  at TEXT NOT NULL,
  CHECK ((result = 'refused') = (reason IS NOT NULL))
);
CREATE INDEX actions_task ON actions(task_id, at);
CREATE INDEX actions_count ON actions(job, action, result, scope);

CREATE TABLE handled (
  job TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT,
  at TEXT NOT NULL,
  PRIMARY KEY (job, key)
);

CREATE TABLE engine_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  control TEXT NOT NULL CHECK (control IN ('running','paused','stopped')),
  usage_paused_until TEXT,
  updated_at TEXT NOT NULL
);
INSERT INTO engine_state (id, control, usage_paused_until, updated_at)
  VALUES (1, 'running', NULL, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
```

- The partial unique index is the one-open-task rule (02 FR-4). It covers top-level tasks only (see Cross-plan notes). The trigger backs up "closed never reopens" (02 FR-5) below the TypeScript checks, so no future code path can reopen a task.
- `cost_usd` on a closed task can still change, because a stopped run's cost arrives after its task is cancelled.

### Types

**File**: `engine/src/store/types.ts`

```typescript
import type { JobKey, TaskStatus, CreatedBy, Host, OutwardAction, ActionResult } from '../api/contract.js';

export type OpenStatus = 'new' | 'in progress' | 'needs feedback';
export type ClosedStatus = 'done-auto' | 'done' | 'cancelled';
export const OPEN_STATUSES: readonly OpenStatus[];
export const CLOSED_STATUSES: readonly ClosedStatus[];
export function isClosed(s: TaskStatus): s is ClosedStatus;

export interface TaskRecord {
  handle: string; name: string; job: JobKey; ref: string;
  parent_handle: string | null; status: TaskStatus;
  description: string; notes: string; prompt: string;
  created_by: CreatedBy; approved: boolean; cost_usd: number;
  created_at: string; updated_at: string; closed_at: string | null;
}

export interface NewTaskInput {
  job: JobKey; ref: string;
  subject?: string;               // name built by taskName(); exactly one of subject or name
  name?: string;                  // full name for fixed wording, e.g. "Ready for your approval: roost!812"
  label?: string;                 // replaces the job's label in a built name, e.g. "Fix threads"
  parent?: string;                // parent handle
  description?: string; prompt?: string; notes?: string;
  created_by: CreatedBy;
  status?: 'new' | 'needs feedback';   // default 'new'
}

export interface JobFindingInput {
  job: JobKey; ref: string; subject: string;
  description?: string; prompt?: string; facts: string;
}

export type RunOutcome = 'reported' | 'no_report' | 'budget_cap' | 'usage_limit' | 'stopped' | 'interrupted' | 'failed';

export interface RunRecord {
  id: number; task_handle: string; host: Host; folder: string; session_id: string | null;
  started_at: string; ended_at: string | null; cost_usd: number | null;
  outcome: RunOutcome | null; outcome_detail: string | null;
  job_commit: string; job_folder_dirty: boolean; is_retry: boolean;
}
export interface StartRunInput {
  task: string; host: Host; folder: string; job_commit: string; job_folder_dirty: boolean; is_retry?: boolean;
}
export interface EndRunInput { outcome: RunOutcome; cost_usd?: number | null; session_id?: string | null; detail?: string | null }

export interface ActionInput {
  task: string; run_id?: number | null; action: OutwardAction; target: string;
  scope?: string | null; result: ActionResult; reason?: string | null;
}
export interface ActionRow {
  at: string; action: OutwardAction; target: string; scope: string | null;
  result: ActionResult; reason: string | null; run_started_at: string | null;
}
export interface ActionCountFilter {
  job: JobKey; action: OutwardAction; result?: ActionResult; scope?: string; target?: string; ref?: string;
}

export type EngineControl = 'running' | 'paused' | 'stopped';
export interface PersistedEngineState { control: EngineControl; usage_paused_until: string | null; updated_at: string }

export interface TaskChange { task: TaskRecord; from: TaskStatus }
```

`TaskRecord` has no numeric `id`. The numeric id never leaves SQL: every public method takes and returns the `tk_` handle (02 FR-3, AC-9; FRI-2 Cross-plan notes). `RunRecord.id` is a run id, which is internal to the engine and never shown.

### Names, handles and text limits

**File**: `engine/src/store/naming.ts`

```typescript
export const JOB_LABELS: Readonly<Record<JobKey, string>> = {
  reviews: 'Review', 'mr-comments': 'MR Comments', pipelines: 'Pipelines', rebases: 'Rebase', 'ad-hoc': 'Ask Friday',
};
export const LIMITS = { name: 200, subject: 80, ref: 300, description: 4000, notes: 32000, promptBytes: 1_048_576 } as const;
export function newHandle(): string;
export function shortRef(ref: string): string;
export function taskName(p: { job: JobKey; ref: string; subject: string; label?: string }): string;
export function checkText(field: 'description' | 'notes' | 'prompt' | 'name' | 'ref', value: string): void;
export function charLength(s: string): number;   // Array.from(s).length, the same count as SQLite length()
```

- `newHandle()`: `'tk_' + base32(crypto.randomBytes(10))`, using the RFC 4648 alphabet in lowercase (`abcdefghijklmnopqrstuvwxyz234567`) with no padding. 80 bits gives exactly 16 characters. On the very unlikely UNIQUE clash, `TaskStore` retries the insert once with a new handle.
- `shortRef`: `group/sub/repo!123` becomes `repo!123` (the last path segment before `!`). Anything else, such as `sc-47293` or `jobs/reviews/job.md`, is returned unchanged.
- `taskName`: `` `${label ?? JOB_LABELS[job]} ${shortRef(ref)}, ${subject}` ``. The subject is trimmed and its internal whitespace, newlines included, is collapsed to single spaces. An empty subject throws `InvalidTaskInputError`. A subject over 80 characters is cut to 79 and ends in `…`. Examples: "Rebase ion!4657, archive server", "Pipelines ion!4657, failed unit tests", "Fix threads ion!4702, null check".
- A `name` given directly must be one line, 1 to 200 characters, and contain `shortRef(ref)`. Otherwise it throws `InvalidTaskInputError`. This keeps every name made of its job's wording and its ref (02 FR-3).
- `checkText` throws `FieldTooLongError(field, limit, actual)` for description over 4,000 characters, notes over 32,000, prompt over 1 MiB in UTF-8 bytes (`Buffer.byteLength`), name over 200 or ref over 300. A ref must also be one line and non-empty.

### Task rules

**File**: `engine/src/store/tasks.ts`

```typescript
export class TaskStore {
  constructor(db: Db, now: () => Date, log: Logger);

  create(input: NewTaskInput): TaskRecord;
  recordFinding(input: JobFindingInput): { task: TaskRecord; created: boolean };
  get(handle: string): TaskRecord;                       // throws TaskNotFoundError
  find(handle: string): TaskRecord | undefined;
  openFor(job: JobKey, ref: string): TaskRecord | undefined;   // top-level open task
  children(handle: string): TaskRecord[];                // oldest first
  findByName(name: string, opts?: { openOnly?: boolean }): TaskRecord[];   // case-insensitive exact match, newest first

  appendNote(handle: string, text: string): TaskRecord;
  setPrompt(handle: string, prompt: string): TaskRecord;
  markInProgress(handle: string): TaskRecord;            // open → 'in progress'
  requeue(handle: string, note?: string): TaskRecord;    // open → 'new'
  escalate(handle: string, note: string): TaskRecord;    // → 'needs feedback'
  approve(handle: string): TaskRecord;
  close(handle: string, status: 'done-auto' | 'done', opts?: { note?: string; whenChildrenOpen?: 'refuse' | 'wait' }):
    { task: TaskRecord; waiting: boolean; changes: TaskChange[] };
  cancel(handle: string, note?: string): { task: TaskRecord; changes: TaskChange[] };

  listNeedsMe(): TaskRecord[];
  listHandled(q: { from: string; to: string; search?: string | null }): TaskRecord[];
  listRunnable(): TaskRecord[];
  listOpen(job?: JobKey): TaskRecord[];
  isAwaitingApproval(t: TaskRecord): boolean;
}
```

Each mutating method runs in one `db.transaction`, sets `updated_at` to `now().toISOString()`, and returns the fresh record. Every method on a closed task throws `ClosedTaskError`, which names the task and its status. `close` and `cancel` are the exceptions described below.

**Creating (`create`)**:
- Validates text with `checkText`, and builds the name as in the naming section.
- `approved` is `created_by !== 'agent'` (02 FR-23: Mike's tasks and job tasks run at once, agent tasks wait). An agent-created task must start `new`. `status: 'needs feedback'` together with `created_by: 'agent'` throws `InvalidTaskInputError`.
- With `parent`: the parent must exist and be open, or `create` throws `TaskNotFoundError` or `ClosedTaskError`. The child stores `parent_id` and takes no part in the one-open rule.
- Without `parent`: if `openFor(job, ref)` exists, it throws `OpenTaskExistsError(existing.name)`. The check runs first so the message names the task. The unique index stops any race.
- `closed_at` is null and `cost_usd` is 0.

**Job findings (`recordFinding`, 02 FR-4, AC-1)**: the precheck path.
- No open top-level task for `job` and `ref`: `create({ ..., created_by: 'job', notes: facts })`, returning `created: true`.
- An open task exists: append `facts` with `appendNote`, replace `prompt` when one is given (the next run gets it; a running run keeps its own copy, FRI-10), and return `created: false`. The existing task's name, status and `approved` stay as they are, so a task in `needs feedback` stays one item (02 FR-9).
- A closed task for the same ref is ignored, so new work becomes a new task (02 FR-5).

**Notes (`appendNote`)**: the new notes are `notes === '' ? text : notes + '\n\n' + text`, with `text` trimmed and empty text refused. When the result would pass 32,000 characters, the oldest paragraphs are dropped until it fits, and the notes then start with the line `[Earlier notes trimmed.]`. If `text` alone is over the limit, it throws `FieldTooLongError`. Trimming is a deliberate silent cut:
- The newest facts and the open questions are what Mike needs. The oldest are also in the run records and the action log.
- Refusing would make every later precheck on a long-lived task fail, and the task would stop collecting facts.
- The cut is marked in the notes themselves and logged at `warn` with the task name, so it is visible.

**Escalation (`escalate`, 02 FR-9)**: from `new` or `in progress`, it sets `needs feedback` and appends the note. On a task already in `needs feedback`, it only appends the note. There is never a second item. The open escalation is the task's own status, so one task is at most one item in "Friday Needs Me".

**Approval (`approve`, 02 FR-23)**: allowed only when `isAwaitingApproval(t)`, which means `created_by === 'agent' && !approved && status === 'new'`. It sets `approved = 1`. Otherwise it throws `NotAwaitingApprovalError`.

**Closing (`close`, 02 FR-7, FR-5)**:
1. A closed task throws `ClosedTaskError`.
2. If the task has an open child:
   - `whenChildrenOpen: 'refuse'` (the default, used for Mike's Done) throws `ParentHasOpenChildrenError`, naming the open children.
   - `'wait'` (used when a parent's run reports `done-auto` or `done` while its children work) sets the parent to `in progress`, appends the note, and returns `waiting: true`. FR-7 then closes the parent when the last child closes.
3. Otherwise it sets `status`, sets `closed_at = updated_at`, and appends the note.
4. Then `autoCloseAncestors(task)` runs in the same transaction.

**Parent auto-close (`autoCloseAncestors`, private)**: let `p` be the parent of the task that just closed. If `p` is open, has no open child, and is not in `needs feedback`, it closes `p` as `done-auto` when every child is `done-auto`, and as `done` otherwise. The note is `All child tasks closed.` Then it repeats for `p`'s parent. A parent in `needs feedback` stays open with that note appended, because it is Mike's open item (see Cross-plan notes). Each auto-close is added to `changes`.

**Cancel cascade (`cancel`, 02 FR-8, AC-3)**: in one transaction:
- Every open descendant, depth first with the deepest first, goes to `cancelled` with the note `Cancelled with its parent task.` No auto-close runs for the ancestors being cancelled.
- Then the task itself is cancelled with the caller's note.
- Then `autoCloseAncestors` runs on the task's own parent.
- Closed descendants are not changed.
- `changes` lists every task that moved, so FRI-12 can stop the runs of cancelled tasks.
- Cancelling an already-closed task throws `ClosedTaskError`.

**Status moves (`markInProgress`, `requeue`)**: allowed only between open statuses. `markInProgress` is for FRI-10 and FRI-12 at run start. `requeue` serves FRI-12's single retry of an interrupted run and FRI-17's "Waiting for Bartleby" (03 FR-20). Neither method changes `approved`.

**Queries** (none of them returns the numeric id):
- `listNeedsMe` (04 FR-2): `status = 'needs feedback' OR (status = 'new' AND created_by = 'agent' AND approved = 0)`, ordered by `updated_at DESC, id DESC`.
- `listHandled` (04 FR-3): `status = 'done-auto' AND closed_at >= :from AND closed_at < :to`, plus `name LIKE '%' || :search || '%' ESCAPE '\'` when a search is given. The `%`, `_` and `\` characters in the search are escaped. SQLite's `LIKE` ignores ASCII case. It orders by `closed_at DESC, id DESC`. The default range and validation stay with FRI-13.
- `listRunnable` (for FRI-12): `status = 'new' AND approved = 1`, oldest `created_at` first.
- `listOpen(job?)`: open tasks, oldest first.

### Runs and cost roll-up

**File**: `engine/src/store/runs.ts`

```typescript
export class RunLog {
  constructor(db: Db, now: () => Date);
  start(input: StartRunInput): RunRecord;
  setSession(runId: number, sessionId: string): RunRecord;
  end(runId: number, result: EndRunInput): RunRecord;
  forTask(handle: string): RunRecord[];             // oldest first
  last(handle: string): RunRecord | undefined;      // newest started_at; the source of the Resume command (02 FR-6)
  open(): RunRecord[];
  markInterrupted(): RunRecord[];
}
```

- `start` runs in one transaction. The task must be open and `approved`, or it throws `ClosedTaskError` or `NotApprovedError`. It inserts the run (a second open run on the task throws `RunAlreadyOpenError`) and sets the task to `in progress`.
- `end` sets `ended_at`, `outcome`, `outcome_detail`, `cost_usd` and `session_id` (when given). Then it recomputes `tasks.cost_usd = COALESCE(SUM(runs.cost_usd), 0)` for that task, closed or not (01 Cost). Ending a run that has already ended throws `RunAlreadyEndedError`. It does not change the task's status. The caller decides that with `close`, `escalate` or `requeue`, because 02 FR-10, FR-15 and FR-16 give different notes.
- `markInterrupted` (01 Reliability, 02 FR-19) is called once at engine start. Every run with `ended_at IS NULL` gets `outcome = 'interrupted'` and `ended_at = now`. It returns those runs. FRI-12 then requeues each task, with `is_retry` set on the next `start`, or escalates it when the interrupted run was already a retry.
- No Resume text is stored (02 FR-6). FRI-13 builds it from `host`, `folder` and `session_id`.

### Action log, handled markers, engine state

**File**: `engine/src/store/records.ts`

```typescript
export class ActionLog {
  constructor(db: Db, now: () => Date);
  record(input: ActionInput): ActionRow;
  forTask(handle: string): ActionRow[];              // oldest first, joined to runs.started_at
  count(filter: ActionCountFilter): number;
}
export class HandledMarkers {
  constructor(db: Db, now: () => Date);
  get(job: JobKey, key: string): { value: string | null; at: string } | undefined;
  isHandled(job: JobKey, key: string): boolean;
  mark(job: JobKey, key: string, value?: string | null): void;   // insert or replace
  clear(job: JobKey, key: string): void;
}
export class EngineStateStore {
  constructor(db: Db, now: () => Date);
  get(): PersistedEngineState;
  setControl(control: EngineControl): PersistedEngineState;
  setUsagePause(untilIso: string | null): PersistedEngineState;
}
```

- `ActionLog.record` (03 FR-14): it stores the task's `job` with the row, so counts work across tasks. `refused` needs a `reason`, and other results must not have one (`InvalidTaskInputError`). The action may be recorded on a closed task, because a refused request after a close is still logged.
- `ActionLog.count` counts rows matching `job`, `action` and `result` (default `done`), plus `scope`, `target` and `ref` (via the task) when given. `would` rows never count unless asked for, so dry-run never uses up a live limit (05 FR-19; POC `store.ts:193-203`). `scope` is a key the caller groups by. For Pipelines, it is the head commit.
- `HandledMarkers` is keyed by job, with an optional value. Reviews stores the last reviewed head as `value` for key `<project>!<iid>`. Pipelines marks `<project>!<iid>@<sha>`. The keys are each job's to choose.
- `EngineStateStore` keeps one row. `setUsagePause` validates an ISO timestamp or null, and throws `InvalidTaskInputError` otherwise. The API's `paused_usage` state is derived by FRI-12 and FRI-13 from `control = 'running'` and `usage_paused_until > now`, and is not stored.

### Facade

**File**: `engine/src/store/index.ts`

```typescript
export interface StoreOptions { file?: string; now?: () => Date; log?: Logger }   // file defaults to dbPath()
export interface Store {
  tasks: TaskStore; runs: RunLog; actions: ActionLog; handled: HandledMarkers; engine: EngineStateStore;
  transaction<T>(fn: () => T): T;     // wraps db.transaction so callers can combine steps
  close(): void;
}
export function openStore(opts?: StoreOptions): Store;
export * from './types.js';
export * from './errors.js';
export { taskName, shortRef, JOB_LABELS, LIMITS } from './naming.js';
```

**File**: `engine/src/store/errors.ts`: `TaskNotFoundError`, `ClosedTaskError`, `OpenTaskExistsError`, `ParentHasOpenChildrenError`, `NotAwaitingApprovalError`, `NotApprovedError`, `FieldTooLongError`, `InvalidTaskInputError`, `RunNotFoundError`, `RunAlreadyOpenError`, `RunAlreadyEndedError`, `StoreTooNewError`. All extend `StoreError extends Error`. Messages name tasks by name, never by numeric id. `TaskNotFoundError` names the handle.

## Error Handling
- Unknown handle → `TaskNotFoundError`. Unknown run id → `RunNotFoundError`.
- Any change to a closed task's status → `ClosedTaskError`. If code bypasses the check, the SQLite trigger aborts with "a closed task never reopens".
- A second open top-level task for a job and ref → `OpenTaskExistsError`. The unique index is the backstop.
- Closing a parent with open children → `ParentHasOpenChildrenError`, or a deferred close with `wait`.
- Text over its limit → `FieldTooLongError`. The one exception is `appendNote`'s marked trim (justified above).
- An invalid subject, name, ref or input combination → `InvalidTaskInputError`.
- A run on an unapproved task → `NotApprovedError`. A second open run → `RunAlreadyOpenError`.
- A database newer than the code → `StoreTooNewError`. SQLite errors (constraint, busy after 5 s, disk) are rethrown unchanged. Nothing is swallowed.

## Unit Test Specifications

All tests use `node:test` and `node:assert/strict` under `tempRoot()`. They have no spec or plan IDs in their names. `test/support/store.ts` exports `testStore(opts?: { start?: string }): { store: Store; clock: { now(): Date; advance(ms: number): void }; file: string }`. The clock starts at `2026-12-14T16:00:00.000Z` by default, and each mutation advances it by 1 ms so ordering is deterministic.

### Naming (`naming.test.ts`)
| Case | Input | Expected |
|---|---|---|
| Built name | rebases, `metarouter/ion!4657`, "archive server" | `Rebase ion!4657, archive server` |
| Label override | mr-comments, label "Fix threads" | `Fix threads ion!4702, null check` |
| Story ref | ad-hoc, `sc-47293` | `Ask Friday sc-47293, …` |
| Whitespace collapsed | subject "a\n  b" | `…, a b` |
| Long subject | 100 characters | subject part is 80 characters and ends in `…` |
| Empty subject | "  " | `InvalidTaskInputError` |
| Handle shape | 1,000 `newHandle()` calls | all match `^tk_[a-z2-7]{16}$` and are distinct |
| Prompt limit in bytes | 600,000 two-byte characters | `FieldTooLongError` for prompt |

### Database (`db.test.ts`)
| Case | Expected |
|---|---|
| Fresh file | `user_version` equals `MIGRATIONS.length`, file mode `0o600`, `journal_mode` is `wal`, `foreign_keys` is 1 |
| Reopen | reopening applies nothing new and keeps the data |
| Newer database | `user_version` set to 99 → `StoreTooNewError` |
| Default path | `openStore()` under `tempRoot()` creates `<root>/app-support/friday.db` |
| No job settings stored | across all tables, no column named `enabled`, `mode`, `schedule`, `timezone`, `model`, `budget_usd` or `options` |
| Trigger | raw `UPDATE tasks SET status='new', closed_at=NULL` on a closed task throws "a closed task never reopens" |

### Task rules (`tasks.test.ts`)
| Case | Expected |
|---|---|
| Same ref found twice | two `recordFinding` calls for pipelines `metarouter/ion!4657` → one task. The second returns `created: false`, and both facts are in its notes in order |
| Prompt replaced on finding | the second finding with a new prompt → the task's prompt is the new one |
| Same ref after close | close the task, then a finding → a new task with a different handle |
| Different job, same ref | reviews and pipelines on one MR → two tasks |
| Direct duplicate | `create` for an open job and ref → `OpenTaskExistsError` naming the open task |
| Escalated task keeps one item | an escalated task gets a finding → still one task in `needs feedback`, listed once in `listNeedsMe` |
| Escalate twice | two `escalate` calls → status `needs feedback`, both notes kept, one task |
| Closed never reopens | after `close`, each of `escalate`, `requeue`, `markInProgress`, `appendNote`, `approve`, `close` and `cancel` throws `ClosedTaskError` |
| Agent task waits | `create` with `created_by: 'agent'` → `approved` false, in `listNeedsMe`, not in `listRunnable` |
| Mike and job tasks run | `created_by: 'mike'` and `'job'` → `approved` true, in `listRunnable` |
| Approve | an agent task → approved, leaves `listNeedsMe`, enters `listRunnable`. A second approve → `NotAwaitingApprovalError` |
| Approve job task | → `NotAwaitingApprovalError` |
| Agent cannot start escalated | `created_by: 'agent'` with `status: 'needs feedback'` → `InvalidTaskInputError` |
| Notes trim | notes near the limit plus a new paragraph → length ≤ 32,000, starts with `[Earlier notes trimmed.]`, keeps the newest paragraph |
| Handled list | done-auto tasks inside and outside the range, one `done` and one `cancelled` → only done-auto tasks in the range, newest first |
| Handled search | search `ION` → matches `…ion!4657…`; search `50%` matches literally |
| No numeric id | `JSON.stringify` of every `TaskRecord` returned in this file has no key `id` or `parent_id` |

### Parent and child (`task-tree.test.ts`)
| Case | Expected |
|---|---|
| Both children done-auto | close child A then child B as `done-auto` → after A the parent is open. After B the parent is `done-auto`, with `closed_at` set and the note "All child tasks closed." `changes` lists B and the parent |
| One child done | A `done-auto`, B `done` → parent `done` |
| Cancelled child | A `done-auto`, B cancelled → parent `done` |
| Children share the ref | a child with the parent's job and ref is created while the parent is open |
| Mike's Done refused | `close(parent, 'done')` with an open child → `ParentHasOpenChildrenError`, parent unchanged |
| Run report waits | `close(parent, 'done-auto', { whenChildrenOpen: 'wait' })` → `waiting: true`, parent `in progress`. When the child closes, the parent auto-closes |
| Escalated parent stays | parent in `needs feedback`, last child closes → parent stays `needs feedback` with the note appended |
| Grandparent | a three-level chain closes bottom-up when the leaf closes |
| Cancel cascades | parent with one open child, one `done-auto` child and an open grandchild → cancel parent: the open child and the grandchild are `cancelled`, the closed child is unchanged, the parent is `cancelled` |
| Cascade reports changes | `changes` lists the grandchild, the child and the parent, in that order |
| Child of closed parent | `create({ parent })` on a closed parent → `ClosedTaskError` |

### Runs (`runs.test.ts`)
| Case | Expected |
|---|---|
| Start | `start` on a new approved task → run open, task `in progress` |
| Unapproved | `start` on an awaiting agent task → `NotApprovedError` |
| One open run | a second `start` → `RunAlreadyOpenError` |
| Cost roll-up | two runs ending with 0.84 and 1.16 → task `cost_usd` is 2.00 (within 1e-9) |
| Null cost | a run ending with no cost → task cost unchanged |
| Cost after cancel | cancel the task while its run is open, then `end` with 0.5 → task stays `cancelled` and its cost is 0.5 |
| Ended twice | → `RunAlreadyEndedError` |
| Last run | `last` returns the newest run, with `host`, `folder` and `session_id` |
| Version recorded | `job_commit` and `job_folder_dirty` are stored as given |
| Interrupted on restart | open a run, close the store, reopen it, call `markInterrupted` → returns that run with outcome `interrupted`. The task is still `in progress` |

### Records (`records.test.ts`)
| Case | Expected |
|---|---|
| Action rows | `done`, `would`, and `refused` with a reason → `forTask` returns all three in order, with `run_started_at` |
| Refused needs reason | `refused` with no reason → `InvalidTaskInputError` |
| Dry-run does not count | two `would` and one `done` `retry_job` rows with scope `sha1` → `count` is 1 |
| Scope separates | `done` rows on `sha1` and `sha2` → `count` per scope is 1 |
| Unknown action | raw insert of a merge action name → CHECK constraint error |
| Markers | `mark` with a value, `get`, `isHandled`, `clear` |
| Engine state survives restart | `setControl('stopped')`, `setUsagePause(t)`, reopen → same values |
| Bad pause time | `setUsagePause('soon')` → `InvalidTaskInputError` |

### Key scenario: two cycles find the same MR
**Setup**: an empty store.
**Action**: `recordFinding({ job: 'pipelines', ref: 'metarouter/ion!4657', subject: 'failed unit tests', facts: 'Pipeline 1 failed: unit' })`, then the same call with facts `Pipeline 2 failed: lint`.
**Expected**: `listOpen('pipelines')` has one task named `Pipelines ion!4657, failed unit tests`, whose notes contain both fact lines, first-cycle facts first.

## Notes
- Commit and MR title type: `feat`, because this adds a new store module. Suggested title: `feat(engine): add the task store with task rules, run records and action log`.
- Build check: from `engine/`, run `npm install`, then `npm run check`.
- `better-sqlite3` is synchronous. Each call is a short local query, so the event loop is blocked only briefly, and the store is the only writer. A native rebuild is needed if the Node major changes, and `.tool-versions` pins it.
- No existing store exists in the Friday repo. This ports the POC's driver and its pragmas, and replaces its schema.
- No secret is involved. No UI state is involved.

## Cross-plan notes
- **FRI-2 (followed)**: the handle is `tk_` plus 16 lowercase base32 characters from `crypto.randomBytes(10)`, unique, and set at insert. Store records carry only handles. The store imports the contract enums and does not redefine them. If the generated type names differ, use the generated names.
- **Interpretation of 02 FR-4**: the one-open-task rule applies to top-level tasks. Children share their parent's job and ref (the FRI-2 fixture child "Fix threads ion!4702" is `mr-comments` on the parent's MR), so a per-ref rule that included children would forbid every child.
- **02 FR-7 as amended by D-35 (settled)**: a parent in `needs feedback` is not auto-closed when its last child closes. It stays as Mike's item, with "All child tasks closed." appended, until Mike acts. Without this, an MR Comments parent that escalated threads (05 FR-16) would leave "Friday Needs Me" when its fix child closes, without Mike acting.
- **FRI-21**: 05 FR-14 has the parent reply after its child closes, but FR-7 closes the parent at that moment. FRI-21 should post the replies and resolves while handling the child's outbox, through the FRI-6 gate with the parent's ref, before calling `close` on the child. It should not do this in a later parent run.
- **FRI-14**: `finish_task` on a parent uses `close(..., { whenChildrenOpen: 'wait' })`. An ad-hoc task needs a non-empty `ref`, and a second open ad-hoc task on the same ref gets `OpenTaskExistsError`, so the tool should report the open task's name. Mike's finish gives `done`, which the caller chooses.
- **FRI-13**: Done uses `close(handle, 'done')` (default `refuse`), and omits `done` from `TaskRow.actions` while the task has open children. Dismiss uses `cancel`. Approve uses `approve`. `listNeedsMe` and `listHandled` give the list sets and order. `paused_usage` is derived, not stored.
- **FRI-8**: an error item is `create({ job: <the bad job's key>, ref: 'jobs/<key>/job.md', subject: '<the problem>', label: 'Job file error', created_by: 'job', status: 'needs feedback' })`. This gives a name such as "Job file error jobs/reviews/job.md, invalid cron line". The one-open rule then gives one item per job file.
- **FRI-10 and FRI-12**: use `runs.start`, `setSession`, `end` and `markInterrupted`, `tasks.listRunnable` and `engine` state. Run outcomes are the `RunOutcome` union, and a later item that needs another value appends a migration.
- **FRI-6 and FRI-18**: `actions` accepts only the nine 03 FR-11 names. An outbox entry with any other action name is a malformed outbox (03 FR-16). Record it in the task's notes when escalating, not as an action row.
- **FRI-1 (extended)**: adds the first native dependency (`better-sqlite3`). No FRI-1 name changes.

## Code Comment Guidelines
Avoid comments in code. Details around why code was written or what it does belong in the git commit, not in the source files. Comments which are absolutely vital (security warnings, "do not edit" notes, a `gitleaks:allow` suppression marker on a fixture value) may be included in the source files. So-called 'step comments', i.e. '// initialize connection', '// provide user name', etc. should never be placed in source files. Never reference a spec, plan, or decision-record ID in a code comment, such as '// per AC-3' or '// see D-10'. The ID means nothing to a reader without that document open, and that context belongs in the plan or the git commit, not the source file. This rule applies equally to test names and descriptions (`it('...')`, `describe('...')`). Name the behavior under test, never the criterion or plan ID.

## Revision 2026-12-13

- D-35: Mike confirmed that a `needs feedback` parent stays open when its last child closes, until he acts (02 FR-7 amended). The open-question note is now a settled note. No design change.
