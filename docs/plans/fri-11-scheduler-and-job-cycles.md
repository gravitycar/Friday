# Implementation Plan: FRI-11 — Scheduler and job cycles

## Executive Summary
This plan builds the engine's heartbeat: the long-running process that launchd keeps alive, and the clock inside it that decides when each job looks for work. Every few seconds the engine checks each job's file. If the job is on and its cron schedule is due in its own time zone, the engine runs that job's "precheck": a plain-code check of GitLab, with no agent, that creates or updates tasks. A precheck that finds nothing new changes nothing, so no agent starts. Edits to a job's schedule or `enabled` flag apply from the next tick, with no restart. A precheck that keeps failing raises one item for Mike, and closes it once the precheck works again.

## Spec Context
02 FR-12 to FR-14 call for one long-running engine, cycles when a job's cron line is due in its time zone, and a precheck-first cycle that starts no agent when nothing is new (D-3, D-24). 06 FR-7 and AC-1, AC-8 say a schedule edit and `enabled: false` apply from the next cycle or tick, without a restart. This item also holds the engine's composition root, which FRI-12 to FRI-14 extend.

Catalog item: FRI-11 — Scheduler and job cycles
Specification section: 02 Scheduler (FR-12 to FR-14, FR-15 read side), 06 FR-2 (`enabled`, `schedule`, `timezone`), FR-7; 01 Reliability (start-up); 05 FR-2 (cron defaults)
Acceptance criteria addressed: 02 AC-5 — Quiet cycle starts no agent, 06 AC-1 — Schedule edit applies, 06 AC-8 — Disabling a job stops it

Constraints observed:
- 06 DO-NOT-2 (no second copy of job settings in the store): the scheduler reads `JobLibrary.job(key)` fresh on every tick and keeps only the next due time and the parsed `JobSchedule` in memory. The only store writes are tasks (through `recordFinding`), "seen" markers holding GitLab facts (`seen:<key>` → a commit or note id), and failure items. A test searches the database file for the job's schedule string after cycles have run.
- 01 DO-NOT-1 to DO-NOT-3: prechecks get `GitLabReader` (GET only, FRI-5). Any outward action from a precheck's `after` step goes through FRI-6's gate.
- 01 DO-NOT-4, DO-NOT-5: no scheduler module imports `runs/`, `exec.ts` or `node:child_process`, and an import test enforces it. The scheduler starts no agent and passes no credential.
- 01 DO-NOT-6: test fixtures use placeholder tokens with `// gitleaks:allow`.
- 01 DO-NOT-7, DO-NOT-8, 06 DO-NOT-1: not touched.

## Dependencies
- **Blocked by**: FRI-3 (`openStore`, `Store`, `tasks.recordFinding`, `create`, `openFor`, `listOpen`, `appendNote`, `close`, `handled`, `engine.get()`, `testStore()`), FRI-8 (`JobLibrary`, `LiveJobModeSource`).
- **Uses (earlier in build order)**: FRI-1 `createLogger`, `Logger`, `appSupportDir`, `ensureDir`, `tempRoot`; FRI-4 `JOB_KEYS`, `jobDefinition`, `PrecheckId`, `createSchedule`, `JobFile`, `loadEngineSettings`, `EngineSettingsFile`, `RepoConfig`, `DEFAULT_ENGINE_SETTINGS`, `makeCheckout`, `REVIEWS_JOB_MD`; FRI-5 `createGitLabClient`, `GitLabClient`, `GitLabReader`, `GitLabUser`, `currentUser`, `KeychainTokenStore`, `TokenStore`, error classes, `FakeGitLab`, `fakeClient`, `MemoryTokenStore`; FRI-6 `createActionGate`, `ActionGate`, `parseMrRef`; FRI-9 `createWorkspace`, `Workspace`; FRI-10 `encodePromptValues` (`engine/src/runs/prompt.ts`). FRI-10 is not a formal blocker but precedes FRI-11 in the build order; if it is not built, build `runs/prompt.ts` first.
- **Blocks**: FRI-12 (adds the run queue to the composition root and listens to cycles). FRI-13, FRI-14, FRI-19 to FRI-22 use the precheck framework and `EngineContext`.
- No new npm dependency (cron comes from FRI-4's croner wrapper).
- **POC reference**: `plugins/friday/src/runner.ts:228-287` (`runProcess`): precheck first, exit code 3 means "nothing to do" (`:253-256`), a "precheck-failed" escalation raised on failure and settled "the precheck ran cleanly again" (`:250-252`, `:257-261`). v1 keeps that shape in-process: findings replace stdout JSON, and a failure item replaces the escalation. The POC's per-process launchd plists and `inWorkingHours` (`runner.ts:238-240`) are replaced by cron in `job.md`. The stale-pid lock (`runner.ts:72-94`) is ported as the single-engine lock. Precheck signature style follows `src/processes/pipeline-watch/precheck.ts:53` (dependencies passed in).

## File Changes

### New Files
- `engine/src/scheduler/types.ts` — `Clock`, `Precheck`, `PrecheckContext`, `Finding`, `PrecheckResult`, `PrecheckTable`, `CycleReport`
- `engine/src/scheduler/clock.ts` — `systemClock`, `repeat()`
- `engine/src/scheduler/errors.ts` — `PrecheckMissingError`, `PrecheckTimeoutError`, `InvalidFindingError`, `EngineAlreadyRunningError`, `EngineSettingsUnavailableError`
- `engine/src/scheduler/identity.ts` — `MikeIdentity`
- `engine/src/scheduler/findings.ts` — `applyFindings()`
- `engine/src/scheduler/failure-items.ts` — `CycleFailureItems`, `classifyCycleError()`
- `engine/src/scheduler/cycle.ts` — `runCycle()`
- `engine/src/scheduler/scheduler.ts` — `Scheduler`
- `engine/src/scheduler/prechecks.ts` — `PRECHECKS` (empty table that FRI-19 to FRI-22 fill)
- `engine/src/scheduler/index.ts` — re-exports
- `engine/src/settings-cache.ts` — `EngineSettingsCache`
- `engine/src/engine-lock.ts` — `acquireEngineLock()`
- `engine/src/engine.ts` — `startEngine()`, `EngineContext`, `EngineHandle`
- `engine/src/main.ts` — the process entry point
- `engine/test/support/fake-clock.ts` — `FakeClock`
- Tests: `engine/test/scheduler.test.ts`, `scheduler-cycle.test.ts`, `scheduler-failure-items.test.ts`, `scheduler-identity.test.ts`, `scheduler-imports.test.ts`, `settings-cache.test.ts`, `engine-lock.test.ts`, `engine-start.test.ts`

### Modified Files
- `engine/src/paths.ts` — add `engineLockPath()` = `path.join(appSupportDir(), 'engine.lock')`
- `engine/package.json` — add script `"start": "node dist/src/main.js"`

## Implementation Details

### Types (`engine/src/scheduler/types.ts`)

```typescript
export interface Clock {
  now(): Date;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;   // resolves early, without throwing, when signal aborts
}

export interface PrecheckContext {
  job: JobFile;                      // live version captured at cycle start
  gitlab: GitLabReader;              // GET only
  gate: ActionGate;                  // only for `after` steps that act (FRI-22's engine rebase)
  me: GitLabUser;
  repos: readonly RepoConfig[];
  store: Store;
  now: Date;
  signal: AbortSignal;
  log: Logger;
}

export interface Finding {
  ref: string;                                   // formatMrRef(), e.g. "metarouter/ion!4657"
  subject: string;
  facts: string;                                 // appended to the task's notes
  values: Readonly<Record<string, string>>;      // job placeholder values
  description?: string;
  seen: { key: string; value: string };          // what makes this finding new, e.g. { key: "metarouter/ion!4657", value: headSha }
}
export interface RecordedFinding { finding: Finding; task: TaskRecord; created: boolean }
export interface PrecheckResult {
  findings: readonly Finding[];
  after?: (recorded: readonly RecordedFinding[], ctx: PrecheckContext) => Promise<void>;
}
export type Precheck = (ctx: PrecheckContext) => Promise<PrecheckResult>;
export type PrecheckTable = Readonly<Partial<Record<PrecheckId, Precheck>>>;

export type CycleOutcome = 'quiet' | 'work' | 'failed';
export interface CycleReport {
  job: JobKey; due: string; started_at: string; ended_at: string;
  outcome: CycleOutcome; created: number; updated: number; unchanged: number;
  error: string | null;
}
```

### Clock (`engine/src/scheduler/clock.ts`)
- `systemClock`: `now = () => new Date()`, `sleep` via `setTimeout` (unref'd), cleared on abort.
- `repeat(clock, everyMs, fn, signal): Promise<void>`: loop `await fn()` (a throw is logged by the caller's `fn`), then `await clock.sleep(everyMs, signal)` until aborted. Used for the hourly sweep.

### Identity (`engine/src/scheduler/identity.ts`)

```typescript
export class MikeIdentity {
  constructor(gitlab: GitLabReader, log: Logger);
  get(signal?: AbortSignal): Promise<GitLabUser>;   // currentUser(), cached for the engine's life
  forget(): void;                                    // after a credential failure, so a new token is picked up
}
```
Concurrent `get` calls share one in-flight promise. A failed fetch is not cached. Mike is the token's own user (FRI-5); nothing is configured.

### Applying findings (`engine/src/scheduler/findings.ts`)

```typescript
export interface ApplyResult { recorded: RecordedFinding[]; unchanged: number }
export function applyFindings(store: Store, job: JobFile, repos: readonly RepoConfig[], findings: readonly Finding[]): ApplyResult;
```
1. Validate every finding before any write. Each failure throws `InvalidFindingError(job, ref, reason)`, and the cycle fails with nothing written:
   - `parseMrRef(ref)` is not null, and its project is in `repos` (01 FR-3 limits Friday to configured repos).
   - Every key in `values` is one of `jobDefinition(job.key).placeholders` names. Commons and option names are refused, because FRI-4's `renderPrompt` would throw `PlaceholderConflictError` at run start.
   - `seen.key` and `seen.value` are non-empty single lines.
2. In one `store.transaction`, for each finding in order:
   - `marker = 'seen:' + seen.key`. If `store.handled.get(job.key, marker)?.value === seen.value`, count it as `unchanged` and skip it. This is how a cycle "finds what changed since the last cycle" (02 FR-14). The `seen:` prefix keeps these markers apart from the jobs' own keys, such as Reviews' last reviewed head.
   - Otherwise `store.tasks.recordFinding({ job: job.key, ref, subject, description, prompt: encodePromptValues(values), facts })`, then `store.handled.mark(job.key, marker, seen.value)`, and push `{ finding, task, created }`.
3. A finding whose earlier task Mike closed or dismissed, with the same `seen.value`, stays skipped. A new commit or note gives a new value and so a new task (02 FR-5).

### Failure items (`engine/src/scheduler/failure-items.ts`)

```typescript
export type CycleFailureKind = 'transient' | 'credential' | 'error';
export function classifyCycleError(err: unknown): { kind: CycleFailureKind; message: string };
export const PRECHECK_ITEM_LABEL = 'Precheck failed';
export const GITLAB_ACCESS_LABEL = 'GitLab access';
export const GITLAB_ACCESS_REF = 'gitlab-access';
export const TRANSIENT_ITEM_THRESHOLD = 3;

export class CycleFailureItems {
  constructor(store: Store, log: Logger);
  report(job: JobKey, err: unknown): void;
  resolve(job: JobKey): void;
}
```
`classifyCycleError`:
| Error | Kind | Message |
|---|---|---|
| `GitLabRateLimitedError` | transient | `GitLab asked Friday to wait until <retryAt ISO>` |
| `PrecheckTimeoutError`, `GitLabHttpError` with status ≥ 500, a `fetch` `TypeError` | transient | the error's message |
| `TokenMissingError`, `InvalidTokenFormatError`, `KeychainError`, `GitLabAuthError` | credential | the error's message (it names `friday token setup gitlab`) |
| anything else, including `PrecheckMissingError`, `InvalidFindingError`, `GitLabForbiddenError`, store errors | error | the error's message |

`report(job, err)` keeps an in-memory count of consecutive failures per job, and the last message:
- **transient**: log `warn`. An item opens only once the count reaches `TRANSIENT_ITEM_THRESHOLD`. A rate-limited GitLab or a short network drop is not Mike's work. Three failed cycles in a row is.
- **credential**: one shared item for all jobs, because a missing token stops every job at once. `identity.forget()` is called by the cycle. If `store.tasks.listOpen()` holds no open task with ref `gitlab-access` whose name starts with `GITLAB_ACCESS_LABEL + ' '`, create `{ job, ref: GITLAB_ACCESS_REF, subject: message, label: GITLAB_ACCESS_LABEL, created_by: 'job', status: 'needs feedback', description: message + '\n\nFriday skips every job\'s cycle until GitLab accepts its token. Friday closes this item by itself once it does.' }`.
- **error**: a per-job item at once: `{ job, ref: 'precheck:' + job, subject: message, label: PRECHECK_ITEM_LABEL, created_by: 'job', status: 'needs feedback', description: message + '\n\nThe job keeps its schedule, and Friday closes this item by itself when a cycle succeeds.' }`.
- When an item of that kind is already open, append a note only when the message differs from the last one recorded in memory, so a failure every ten minutes does not fill the notes.
- An open task on that ref that is not one of these items (only an `ad-hoc` task Mike made with the exact ref): log at `error`, and leave it alone, as FRI-8 does.

`resolve(job)` clears the job's count. It closes `precheck:<job>` for that job `done-auto` with the note "The precheck ran cleanly again." (the POC's wording, `runner.ts:251`), and closes the shared `gitlab-access` item `done-auto` with "GitLab accepts Friday's token again." Both look in the store, not in memory, so an item left open before a restart closes on the first good cycle after it.

### One cycle (`engine/src/scheduler/cycle.ts`)

```typescript
export const PRECHECK_TIMEOUT_MS = 5 * 60_000;
export interface CycleDeps {
  store: Store; gitlab: GitLabReader; gate: ActionGate; identity: MikeIdentity;
  settings: EngineSettingsCache; prechecks: PrecheckTable; failures: CycleFailureItems;
  clock: Clock; log: Logger;
}
export async function runCycle(deps: CycleDeps, job: JobFile, due: Date, stop: AbortSignal): Promise<CycleReport>;
```
1. `signal = AbortSignal.any([stop, timeoutSignal])`, where the timeout aborts with `PrecheckTimeoutError(job.key, PRECHECK_TIMEOUT_MS)` (a `clock.sleep`-driven controller, so fake clocks drive it).
2. `precheck = prechecks[jobDefinition(job.key).precheck!]`. If it is missing, throw `PrecheckMissingError(job.key)`. That error says the job has a file but no precheck in engine code.
3. `me = await identity.get(signal)`, `repos = settings.current().repos`.
4. `result = await precheck(ctx)`, then `applied = applyFindings(store, job, repos, result.findings)`.
5. When `result.after` is set and something was recorded, `await result.after(applied.recorded, ctx)`.
6. `failures.resolve(job.key)`. Outcome is `work` when anything was recorded, else `quiet`.
7. Any throw from steps 2 to 5: if the stop signal aborted (shutdown), the report is `failed` with error `"engine stopping"`, and no item is raised. Otherwise `failures.report(job.key, err)`, `identity.forget()` for a credential failure, and outcome `failed`. A failed cycle never throws out of `runCycle`.
8. Log `info` "cycle finished" with `job`, `outcome`, `created`, `updated`, `unchanged`, `ms`. Log `error` with the message for a failure.

A failure in `after` (step 5) comes after the findings were committed, which is intended: the tasks exist, and the job's `after` step is retried by the next cycle that finds new work. FRI-22 documents what its step does on a retry.

### Scheduler (`engine/src/scheduler/scheduler.ts`)

```typescript
export const TICK_MS = 5_000;
export const CATCH_UP_WINDOW_MS = 30 * 60_000;

export interface SchedulerDeps extends CycleDeps {
  jobs: JobLibrary;
  onCycle?: (report: CycleReport) => void;    // FRI-12 wakes its queue from this
}
export interface JobScheduleStatus { job: JobKey; next_due: string | null; running: boolean; last: CycleReport | null }

export class Scheduler {
  constructor(deps: SchedulerDeps);
  start(): void;                       // runs the tick loop until stop()
  stop(): Promise<void>;               // aborts running prechecks with "shutdown", waits for them
  tick(): Promise<void>;               // one pass; public for tests
  idle(): Promise<void>;               // resolves when no cycle is running; for tests and shutdown
  status(): JobScheduleStatus[];       // registry order, for FRI-13 and `friday status`
}
```
Per job, in memory only: `{ sig: string; schedule: JobSchedule; nextDue: Date | null; running: Promise<void> | null; last: CycleReport | null }`.

`start()`: loop `await this.tick(); await clock.sleep(TICK_MS, stopSignal)` until stopped. A second `start()` throws. The scheduler keeps a private `firstTick` flag, true until the first `tick()` after `start()` finishes.

`tick()`:
1. `now = clock.now()`. `await settings.refresh()` (keeps the last good copy on failure). `control = store.engine.get().control`.
2. For each key in `JOB_KEYS` where `jobDefinition(key).scheduled`:
   - `job = jobs.job(key)`. If it is null (no good version, FRI-8) or `job.settings.enabled !== true`, drop the job's state, except a running cycle, which finishes. Continue. This is 06 AC-8: a disabled job starts no cycle from the next tick. Re-enabling computes the next due time from that moment, so no cycle starts at once.
   - `sig = schedule + '|' + timezone`. When `sig` differs from the stored one (first sight, or Mike edited either field), set `schedule = createSchedule(...)` and store `sig`. Then:
     - If this is the job's first sight on the scheduler's first tick after `start()` (`firstTick` and no stored state), set `nextDue = schedule.nextAfter(new Date(now - CATCH_UP_WINDOW_MS))` and fall through to the checks below. A slot missed within the last 30 minutes before the engine started then runs once, on this tick, through the existing window check (02 FR-13).
     - Otherwise (a schedule edit, or a re-enable, or a job first seen later), set `nextDue = schedule.nextAfter(now)` and continue. This is 06 AC-1: the new cron line decides the next cycle, with no restart. A bad edit never reaches here, because FRI-8 keeps the last good `JobFile`.
   - If `nextDue` is null (the cron never runs again) or `now < nextDue`, continue.
   - `due = nextDue`, then `nextDue = schedule.nextAfter(now)`. Skipped slots collapse into one, so a Mac that wakes after an hour asleep runs one cycle, not six.
   - If `control !== 'running'`: log `info` "cycle skipped: engine paused" and continue. Pause and Stop start no new cycle (02 FR-15). The scheduler only reads this state; FRI-12 sets it. There is no catch-up after Resume: the next slot runs.
   - If `now - due > CATCH_UP_WINDOW_MS`: log `info` "missed cycle skipped" with `due` and continue. A cycle due at 17:50 must not fire at 06:00 after a night asleep, outside the hours the cron line states.
   - If `running` is set: log `warn` "previous cycle still running" and continue. There is at most one cycle per job at a time.
   - Otherwise `running = runCycle(deps, job, due, stopSignal).then(r => { last = r; onCycle?.(r) }).finally(() => running = null)`. Cycles of different jobs run side by side; GitLab load is bounded by FRI-5's rate gate.
3. Due checks read `job` fresh on every tick and never hold a `JobFile` across ticks (FRI-8's request). The cycle itself uses the version read at its start.

On engine start every job's state is empty, so the first tick computes each next due time from 30 minutes before the start time. A slot missed while the engine was not running is caught up once if it fell within that window: the 08:00 Rebases cycle missed by a login at 08:10 runs on the first tick, and one missed by a login at 08:40 runs the next weekday. A crash restart may repeat a slot that already ran. That is harmless: the repeat cycle is quiet, because the `seen:` markers already hold its values.

`onCycle` errors are caught and logged at `error`, so a listener cannot stop the scheduler.

### Prechecks table (`engine/src/scheduler/prechecks.ts`)

```typescript
export const PRECHECKS: PrecheckTable = {};
```
FRI-19 to FRI-22 each add their entry (`pipelines`, `reviews`, `mr-comments`, `rebases`) from their own module, such as `engine/src/jobs/pipelines/precheck.ts`. A job whose folder exists before its precheck is built raises the "Precheck failed" item, which is accurate.

### Settings cache (`engine/src/settings-cache.ts`)

```typescript
export class EngineSettingsCache {
  constructor(opts: { load?: () => Promise<EngineSettingsFile>; log: Logger });   // default loadEngineSettings
  refresh(): Promise<void>;
  current(): EngineSettingsFile;     // throws EngineSettingsUnavailableError before the first good load
}
```
FRI-9's `createWorkspace` needs a synchronous `settings()`, and the scheduler needs the repo list, so the engine holds one cache. `refresh()` keeps the last good copy when loading fails, and logs at `error` once per distinct message. Before any good load, `current()` throws. Mac work and cycles then fail loudly with the settings error. Jobs are not runnable then anyway: FRI-8's library skips its scan without settings.

### Single-engine lock (`engine/src/engine-lock.ts`)

```typescript
export interface EngineLock { release(): void }
export function acquireEngineLock(file?: string): EngineLock;   // default engineLockPath()
```
Ported from the POC's `acquireLock` (`runner.ts:72-94`). It writes the pid with flag `wx`. When the file exists, `process.kill(pid, 0)` succeeding, or failing with `EPERM`, means alive: throw `EngineAlreadyRunningError(pid)`. A stale file (`ESRCH`, or not a number) is removed and the write is tried once more. `release()` removes the file only when it still holds this pid. Two engines on one store would double every cycle.

### Composition root (`engine/src/engine.ts`)

```typescript
export interface EngineContext {
  log: Logger; clock: Clock; store: Store; tokens: TokenStore; gitlab: GitLabClient;
  settings: EngineSettingsCache; jobs: JobLibrary; workspace: Workspace;
  workspaceProblem: string | null;          // set when folders.init() failed; FRI-12 then runs no Mac task
  gate: ActionGate; identity: MikeIdentity; scheduler: Scheduler;
}
export interface EngineOptions {
  log?: Logger; clock?: Clock; store?: Store; tokens?: TokenStore; gitlab?: GitLabClient;
  settingsLoader?: () => Promise<EngineSettingsFile>; prechecks?: PrecheckTable; lockFile?: string;
  jobPollMs?: number;
}
export interface EngineHandle { context: EngineContext; stop(reason?: string): Promise<void> }
export const SWEEP_INTERVAL_MS = 60 * 60_000;
export async function startEngine(opts?: EngineOptions): Promise<EngineHandle>;
```
Start order:
1. `lock = acquireEngineLock(opts.lockFile)`.
2. `log = createLogger({ name: 'engine' })`, then `log.info('engine starting', { pid, version })`.
3. `store = openStore()`, `tokens = new KeychainTokenStore()`, `gitlab = createGitLabClient({ tokens, logger: log.child('gitlab') })`.
4. `settings = new EngineSettingsCache(...)`, then `await settings.refresh()`.
5. `jobs = new JobLibrary({ store, log: log.child('jobs'), pollMs })`, then `await jobs.start()`. FRI-8 requires this before the first tick.
6. `workspace = createWorkspace({ settings: () => settings.current(), tokens, gitlab: gitlab.reader(), logger: log.child('workspace') })`. `await workspace.folders.init()` in a try block. On failure set `workspaceProblem` and log `error`. Otherwise start `repeat(clock, SWEEP_INTERVAL_MS, sweep, stopSignal)`, where `sweep` calls `folders.sweep(h => { const t = store.tasks.find(h); return t && { closedAt: t.closed_at } })` and logs its report. The first sweep runs at once (FRI-9's request: at start and hourly).
7. `gate = createActionGate({ store, gitlab, modes: new LiveJobModeSource(jobs), log: log.child('actions') })`. FRI-18 adds `handlers` here, and FRI-19 adds `checks`.
8. `identity`, `failures`, then `scheduler = new Scheduler({ ..., prechecks: opts.prechecks ?? PRECHECKS })`, then `scheduler.start()`.
9. FRI-12 inserts the run queue after step 8, and FRI-13 inserts the API server after the queue. Each adds its field to `EngineContext` and its stop step.

`stop(reason)` runs in reverse order, and each step runs even when an earlier one throws (errors are logged): abort the stop signal, `await scheduler.stop()`, stop the sweep, `await jobs.stop()`, `store.close()`, `await log.close()`, `lock.release()`. A second call returns the first call's promise.

If start-up fails after the lock is taken, the steps done so far are undone, the lock is released, and the error is rethrown.

### Entry point (`engine/src/main.ts`)

```typescript
const handle = await startEngine().catch((err: unknown) => {
  process.stderr.write(`Friday engine failed to start: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
for (const sig of ['SIGTERM', 'SIGINT'] as const) process.once(sig, () => void handle.stop(sig).finally(() => process.exit(0)));
process.on('uncaughtException', (err) => { handle.context.log.error('uncaught exception', { error: String(err) }); void handle.stop('crash').finally(() => process.exit(1)); });
process.on('unhandledRejection', (err) => { handle.context.log.error('unhandled rejection', { error: String(err) }); void handle.stop('crash').finally(() => process.exit(1)); });
```
Exit 1 lets launchd restart the engine (02 FR-12, FRI-15's keep-alive). A crash is never swallowed: the process exits and leaves a log line. `stderr` is used only before the logger exists, because FRI-1 forbids `console.*` in `src/`.

## Error Handling
- Precheck failure (any error) → the cycle ends `failed`, no task is changed, and an item is raised per the failure table. The scheduler keeps running.
- Rate limit or token missing → the cycle is skipped and reported (FRI-5's request), without a crash.
- Bad finding → `InvalidFindingError`, nothing written, and a "Precheck failed" item naming the ref and reason.
- Precheck takes over 5 minutes → `PrecheckTimeoutError` (transient).
- Job file bad → FRI-8 keeps the last good version, so the schedule keeps working. No good version → no cycles.
- Engine settings unreadable at start → `current()` throws, cycles fail with that message, and FRI-8's library already skips scans.
- Workspace `init()` fails → `workspaceProblem` is set and logged. Cycles still run, because they need no folder.
- Second engine → `EngineAlreadyRunningError`, exit 1.
- Silent paths, each deliberate: a transient failure below the threshold gives only a `warn` log (reasons above), and a missed or paused slot gives only an `info` log. Each is visible in the log, and the next slot runs normally.

## Unit Test Specifications
`node:test` with `node:assert/strict`, `tempRoot()`, FRI-3's `testStore()`, FRI-4's `makeCheckout()` with `REVIEWS_JOB_MD` edited per case, a real `JobLibrary` driven by `refresh()`, FRI-5's `FakeGitLab`/`fakeClient` with a `GET user` route returning `{ id: 7, username: 'mike' }`, and a stub `reviews` precheck. Test names describe behavior and carry no IDs.

`test/support/fake-clock.ts`: `class FakeClock implements Clock { constructor(startIso: string); now(); sleep(ms, signal); advance(ms): Promise<void> }`. `advance` moves time and resolves due sleepers in order, flushing microtasks after each.

Default fixture: `schedule: "0 8 * * 1-5"`, `timezone: America/Los_Angeles`, `enabled: true`, clock starting Monday `2026-12-14T15:00:00Z` (07:00 Pacific).

### `Scheduler` (`scheduler.test.ts`)
| Case | Action | Expected |
|---|---|---|
| Due in job's time zone | tick; advance to 15:59:55Z, tick; advance to 16:00:00Z, tick | no cycle before 16:00Z; one cycle at 16:00Z (08:00 Pacific) |
| Missed slot caught up at start | start the scheduler at 16:10:00Z Monday | one cycle (due 16:00Z) on the first tick; `next_due` is Tuesday 16:00Z |
| Slot outside window not caught up at start | start the scheduler at 16:40:00Z Monday | no cycle; `next_due` is Tuesday 16:00Z |
| Schedule edit applies | after the first tick, rewrite to `30 7 * * 1-5`, `jobs.refresh()`, advance to 15:30Z, tick | one cycle at 15:30Z, none at 16:00Z |
| Time zone edit applies | change `timezone` to `America/New_York`, refresh | next due is 13:00Z |
| Bad edit keeps schedule | rewrite with `61 8 * * 1-5`, refresh, advance to 16:00Z | one cycle at 16:00Z |
| Disable stops cycles | `enabled: false`, refresh, advance three days, tick each hour | zero cycles; `status()` `next_due` null |
| Re-enable waits for next slot | then `enabled: true` at Thursday 17:00Z | no cycle at once; next cycle Friday 16:00Z |
| Paused engine | `store.engine.setControl('paused')`, advance to 16:00Z | no cycle; after `'running'` the next cycle is Tuesday 16:00Z |
| Stopped engine | `setControl('stopped')` | no cycle |
| Slots collapse | `*/10 7-17 * * 1-5`; advance 60 min in one step, tick | one cycle |
| Missed slot outside window | advance 14 hours in one step | zero cycles, one "missed cycle skipped" log |
| No overlap | stub precheck awaits a gate; two due slots | one cycle, one "still running" warning |
| Unscheduled job ignored | `ad-hoc` file present | never a cycle for `ad-hoc` |
| Not runnable | `jobs/reviews/job.md` missing | no cycle |
| Stop | `stop()` during a precheck | the precheck's signal aborts; `stop()` resolves; no failure item |
| Listener throw | `onCycle` throws | scheduler keeps ticking; one `error` log |

### Cycles and findings (`scheduler-cycle.test.ts`)
| Case | Expected |
|---|---|
| Finding creates task | one finding → one `reviews` task named from the subject, `prompt` equals `encodePromptValues(values)`, outcome `work`, `created` 1 |
| Quiet cycle starts no agent | the same fake GitLab state in a second cycle → outcome `quiet`, `unchanged` 1, the task's `updated_at` unchanged, and a stub queue started by `onCycle` that launches an agent per runnable task records zero launches for the second cycle |
| New value updates task | same ref, new `seen.value` → `created: false`, facts appended, outcome `work` |
| Closed task, same value | close the task, same finding → skipped |
| Closed task, new value | → a new task |
| Unknown placeholder | `values` holds `task_name` → `InvalidFindingError`; zero tasks; "Precheck failed" item |
| Repo outside settings | ref `other/repo!1` → `InvalidFindingError`; zero tasks |
| Missing precheck | empty table → `PrecheckMissingError`; one "Precheck failed precheck:reviews, …" item |
| `after` sees records | `after` receives the recorded findings with handles |
| Timeout | precheck never resolves; advance 5 min → `failed`, transient |
| Identity cached | three cycles → one `GET user` |
| No settings in store | after cycles, the database file's text has no `0 8 * * 1-5` |

### Failure items (`scheduler-failure-items.test.ts`)
| Case | Expected |
|---|---|
| Rate limit below threshold | two `GitLabRateLimitedError` cycles → no item, two `warn` logs |
| Rate limit at threshold | third → one item |
| Missing token | `TokenMissingError` in `reviews` then `pipelines` → one `gitlab-access` item in `listNeedsMe` |
| Credential item closes | next good cycle → item `done-auto` with "GitLab accepts Friday's token again." |
| Error item at once | a stub throwing `Error('boom')` → one item; same error again → no new note; a different message → one note |
| Item closes on success | → `done-auto` with "The precheck ran cleanly again." |
| Item survives restart | new `CycleFailureItems` on the same store, good cycle → item closed |
| Ref conflict | Mike's `ad-hoc` task on `precheck:reviews` → untouched; `error` log |

### Other tests
- `scheduler-identity.test.ts`: concurrent `get` → one request; a failed fetch is retried next call; `forget()` refetches.
- `scheduler-imports.test.ts`: read every file under `src/scheduler/`; none imports `node:child_process`, `../exec.js` or anything under `../runs/` other than `../runs/prompt.js`.
- `settings-cache.test.ts`: `current()` before load throws; a failed refresh keeps the last good copy and logs once.
- `engine-lock.test.ts`: second acquire with a live pid → `EngineAlreadyRunningError`; a stale pid file is replaced; `release()` leaves another pid's file alone.
- `engine-start.test.ts`: `startEngine` with `tempRoot()`, `MemoryTokenStore`, `fakeClient`, a temp checkout, `FakeClock` and a stub precheck → `jobs` started before the first tick, first sweep ran, `stop()` releases the lock and a second `startEngine` succeeds. A failing `folders.init` (git version stubbed through a symlinked root) sets `workspaceProblem` and the scheduler still runs.

### Key scenario: a quiet cycle
Setup: fake GitLab with one MR `metarouter/ion!4657` at head `abc1234`. The stub precheck emits one finding with `seen: { key: 'metarouter/ion!4657', value: <head> }`. The `onCycle` stub queue launches a fake agent per `listRunnable()` task and then closes it `done-auto`.
Action: cycles at 16:00Z Monday and 16:00Z Tuesday, with no GitLab change.
Expected: Monday creates one task and one launch. Tuesday reports `quiet` with zero launches, zero new tasks and no store write besides the log.

## Notes
- Commit and MR title type: `feat`. Suggested title: `feat(engine): add the engine main loop, cron scheduler and precheck cycles`.
- Build check: from `engine/`, `npm run check`.
- No scheduler, main loop or failure-item mechanism exists yet in the Friday repo. Failure items reuse FRI-3's task rules in the way FRI-8's error items do, not a new mechanism.
- The scheduler never launches agents. Agents start only from FRI-12's queue, which reads `listRunnable()`. A quiet cycle writes nothing, so it can start nothing (02 AC-5).
- Cron evaluation, daylight saving and the five-field check are FRI-4's (`createSchedule`). The scheduler adds only due tracking.
- No secret is handled here. Tokens stay in FRI-5's `TokenStore`.

## Cross-plan notes
- FRI-5 (honored): Mike comes from `currentUser`, cached in `MikeIdentity`. `GitLabRateLimitedError` and `TokenMissingError` skip the cycle and are reported. Extension: `GitLabAuthError`, `InvalidTokenFormatError` and `KeychainError` are treated as credential failures too.
- FRI-8 (honored): one `JobLibrary`, `await start()` before the first tick, `job(key)` read fresh each tick, non-runnable jobs skipped, `LiveJobModeSource` passed to `createActionGate`.
- FRI-9 (honored): `folders.init()` at start, `sweep` at start and hourly.
- FRI-10 (honored): findings store values with `encodePromptValues`.
- FRI-3 "to all" (honored): findings create top-level tasks only. Failure items follow FRI-8's `create` pattern, with the new refs `precheck:<key>` and `gitlab-access`.
- Extension: FRI-11 owns the composition root (`engine/src/engine.ts`) and the entry point (`engine/src/main.ts`), since the catalog gives it "the long-running engine main loop".
- Ask: to FRI-12: add the run queue to `startEngine` after the scheduler, with its field on `EngineContext`; wake it from `onCycle`; set `store.engine` control (the scheduler only reads it); run no Mac task while `workspaceProblem` is set.
- Ask: to FRI-13: add the API server to `startEngine`; `scheduler.status()` is available for engine status.
- Ask: to FRI-15: launchd runs `node <checkout>/engine/dist/src/main.js` (`npm start`); exit code 1 means restart, including a lock conflict, so set a `ThrottleInterval`.
- Ask: to FRI-18 and FRI-19: register push `handlers` and `checks` in the `createActionGate` call in `engine.ts`.
- Ask: to FRI-19 to FRI-22: export a `Precheck`, add it to `PRECHECKS`, set `seen` to what makes the finding new (head SHA, newest non-Mike note id, and so on), and use only the job's registry placeholders as `values` keys.
- Missed slots (settled at Review #3 by 02 FR-13): a slot missed while the engine was not running, or while the Mac was asleep, is caught up once within the 30-minute window. A login at 08:10 runs that day's 08:00 Rebases cycle on the first tick; a login at 08:40 does not.

## Code Comment Guidelines
Avoid comments in code. Details around why code was written or what it does belong in the git commit, not in the source files. Comments which are absolutely vital (security warnings, "do not edit" notes, a `gitleaks:allow` suppression marker on a fixture value) may be included in the source files. So-called 'step comments', i.e. '// initialize connection', '// provide user name', etc. should never be placed in source files. Never reference a spec, plan, or decision-record ID in a code comment, such as '// per AC-3' or '// see D-10'. The ID means nothing to a reader without that document open, and that context belongs in the plan or the git commit, not the source file. This rule applies equally to test names and descriptions (`it('...')`, `describe('...')`). Name the behavior under test, never the criterion or plan ID.

## Revision 2026-12-13

- Review #3 part 1, directive 4: on the scheduler's first tick after `start()`, a job seen for the first time gets `nextDue = schedule.nextAfter(now - CATCH_UP_WINDOW_MS)` and falls through to the window check, so a slot missed within 30 minutes before an engine start runs once. A schedule edit or re-enable keeps `nextAfter(now)`. Replaced the "No cycle at start" test with two tests (start at 16:10Z → one cycle; start at 16:40Z → none, next Tuesday 16:00Z). The open-question bullet now says the slot is caught up within the window, and the plan notes that a crash-restart repeat is quiet because of the `seen:` markers.
