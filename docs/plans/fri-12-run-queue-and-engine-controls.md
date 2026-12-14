# Implementation Plan: FRI-12 — Run queue and engine controls

## Executive Summary
This plan builds the part of the engine that decides when agent runs start and stop. A queue picks up tasks that are ready, sends each one to the Mac or to Bartleby, and never runs more at once than the Mac limit in Settings allows (2 by default) and never more than one at a time on Bartleby, which has no setting. It holds back tasks that an agent created until Mike approves them. Mike can Pause, Resume or Stop the engine. Stop also ends every running agent. The engine remembers these settings across a restart. When Claude reports a usage limit, the queue waits until the reset time. When the engine restarts in the middle of a run, the queue retries that task once and then hands it to Mike.

## Spec Context
02 FR-15 (Pause, Resume, Stop, persisted), FR-16 (budget cap), FR-17 (usage-limit pause), FR-18 (per-host limits, waiting as `new`), FR-19 (one retry after a restart), the FR-23 run gate (agent tasks wait for approval) and FR-24 (ad-hoc host and profile, D-32). FRI-10 decides how one run starts and ends. This item decides which task runs, where, and when. FRI-13 serves the controls, and FRI-17 adds the Bartleby host behind the interface defined here.

Catalog item: FRI-12 — Run queue and engine controls
Specification section: 02 FR-15 to FR-19, FR-23 (run gate), FR-24; 01 Reliability (restart); D-32
Acceptance criteria addressed: 02 AC-6 (Pause and Stop, engine side), 02 AC-7 (usage limit pause), 02 AC-10 (interrupted run retried once). The queue also runs the end-to-end tests for the FR-16 budget-cap escalation (decided in FRI-10) and for the FR-23 run gate (the agent-side test is in FRI-14).

Constraints observed:
- The catalog names no constraints for this item. These spec constraints apply:
- 01 DO-NOT-4 and DO-NOT-5: the queue never builds `claude` arguments or an environment. Every run goes through FRI-10's `MacRunLauncher` (and later FRI-17's launcher), which enforce both. An import test checks that `src/queue/` does not import `node:child_process` or `../exec.js`.
- 01 DO-NOT-1 to DO-NOT-3: the queue makes no GitLab call.
- 01 DO-NOT-6: test fixtures hold no real tokens.
- 06 DO-NOT-2: the queue reads mode, model and budget only from FRI-8's live `JobFile`. The store gets `engine_state` (control and usage pause, which is engine state) and a per-task `run_host`, which records where Mike or a job asked this task to run. Neither holds job settings.
- 04 DO-NOT-2: the engine computes the state and the list of allowed controls (`controlsFor`), so the app derives nothing.
- 01 DO-NOT-7, DO-NOT-8, 06 DO-NOT-1: not touched.

## Dependencies
- Blocked by: FRI-10 (`MacRunLauncher`, `MacRunRequest`, `RunReport`, `UsageLimitSignal`, `StopReason`, `RunBindings`, `McpLaunch`, `sweepRunFiles`, the `runs/errors.ts` classes), FRI-11 (`startEngine`, `EngineContext`, `EngineOptions`, `Clock`, `repeat`, `FakeClock`, `EngineSettingsCache`, `onCycle`, `workspaceProblem`).
- Uses: FRI-1 (`Logger`, `tempRoot`, `CommandFailedError`), FRI-2 (`Host`, `EngineState`, `EngineControl` as the API names it, `EngineStatus`), FRI-3 (`Store`, `TaskRecord`, `tasks.listRunnable/find/requeue/escalate`, `runs.markInterrupted/last`, `engine.get/setControl/setUsagePause`, `handled.get/mark`, `MIGRATIONS`, `testStore()`), FRI-4 (`jobDefinition`, `EngineSettingsFile.run_limits`), FRI-5 (`GitLabRateLimitedError`, `GitLabHttpError`), FRI-8 (`JobLibrary.job/runnable`), FRI-9 (`MrHeadMovedError`, `FolderInUseError`, the `WorkspaceError` classes).
- Blocks: FRI-13 (serves `EngineControls`, calls `queue.wake()` and `queue.stopTasks()`), FRI-17 (implements `HostLauncher` for Bartleby).
- POC: `src/runner.ts:222-226` ran a fixed `max_parallel` per process in `Promise.all` batches. That is replaced by global per-host limits. `src/runner.ts:197-205` retried any failed item once at the next schedule. That is replaced by the single retry of interrupted runs only (02 FR-19). `src/cli.ts:168-195` paused by unloading a plist. That is replaced by the persisted `engine_state`. Nothing from the POC is ported as code.

## File Changes

### New Files
- `engine/src/queue/types.ts`: `HostLauncher`, `HostRunRequest`, `EngineControlView`, `QueueRunning`
- `engine/src/queue/errors.ts`: `EngineControlNotAllowedError`
- `engine/src/queue/routing.ts`: `routeTask`
- `engine/src/queue/start-errors.ts`: `classifyStartError`
- `engine/src/queue/usage.ts`: `usagePauseUntil`, `USAGE_DEFAULT_PAUSE_MS`
- `engine/src/queue/controls.ts`: `EngineControls`, `controlsFor`, `engineStateOf`
- `engine/src/queue/recovery.ts`: `recoverInterruptedRuns`
- `engine/src/queue/mac-host.ts`: `MacHost`, `resolveClaudeBin`
- `engine/src/queue/queue.ts`: `RunQueue`
- `engine/src/queue/index.ts`: re-exports
- `engine/test/support/fake-launcher.ts`: `FakeLauncher`
- Tests: `engine/test/queue.test.ts`, `queue-routing.test.ts`, `queue-controls.test.ts`, `queue-usage.test.ts`, `queue-recovery.test.ts`, `queue-mac.test.ts`, `queue-imports.test.ts`

### Modified Files
- `engine/src/store/schema.ts`: append one migration (migration 3, after FRI-6's migration 2): `ALTER TABLE tasks ADD COLUMN run_host TEXT CHECK (run_host IS NULL OR run_host IN ('mac','bartleby'));`
- `engine/src/store/types.ts` and `engine/src/store/tasks.ts`: `TaskRecord.run_host: Host | null`, and `NewTaskInput.run_host?: Host` (default null). `create` stores it, and `recordFinding` leaves it null. Nothing else changes it.
- `engine/src/engine.ts`: compose the queue, the controls and the launcher (see "Composition"), add `EngineOptions.claudeBin`, `mcpLaunch` and `launchers`, and add `bindings`, `queue` and `controls` to `EngineContext`.
- `engine/test/store/tasks.test.ts`: `run_host` round-trip, and a bad value is refused by the CHECK constraint.
- `engine/test/engine-start.test.ts`: the cases listed under "Engine start".

## Implementation Details

### Types (`engine/src/queue/types.ts`)

```typescript
import type { Host, EngineState, EngineControl as ApiControl } from '../api/contract.js';
export interface HostRunRequest { task: TaskRecord; job: JobFile; isRetry: boolean; signal: AbortSignal }
export interface HostLauncher {
  readonly host: Host;
  ready(waiting: readonly TaskRecord[]): Promise<string | null>;   // null: may dispatch; else the reason
  run(req: HostRunRequest): Promise<RunReport | null>;            // null only for a 'shutdown' stop
}
export interface QueueRunning { mac: number; bartleby: number }
export interface EngineControlView {
  state: EngineState; usage_paused_until: string | null; controls: ApiControl[]; running: QueueRunning;
}
```

`EngineControlView` is the part of FRI-2's `EngineStatus` that this item owns. FRI-13 adds `api_version`, `engine_version` and `needs_me_count`.

### Routing (`engine/src/queue/routing.ts`)

```typescript
export type Route = { kind: 'run'; host: Host } | { kind: 'engine' } | { kind: 'refuse'; message: string };
export function routeTask(task: TaskRecord): Route;
```

The routing rules:
1. `def = jobDefinition(task.job)`.
2. If `task.run_host` is set: when `def.hosts[run_host]` exists, the route is `run` on that host. Otherwise the route is `refuse` with "This task asks to run on <Mac|Bartleby>, but the <job> job cannot run there."
3. If `run_host` is null and `def.hosts.mac` exists, the route is `run` on the Mac.
4. Otherwise the route is `engine`.

What this means for each kind of task:
- An `ad-hoc` task goes to the Mac with `mac-reader` unless Mike named Bartleby, which FRI-14 records as `run_host: 'bartleby'`, giving `bartleby-builder` (02 FR-24, D-32). The profile, the actions and the `job.md` settings all come from the `ad-hoc` entry, because the launcher reads `jobDefinition(task.job)` and the queue passes `jobs.job('ad-hoc')`.
- Bartleby runs happen only when a task asks for one: the MR Comments fix child and the Rebases conflict child (FRI-21, FRI-22) are created with `run_host: 'bartleby'`.
- A top-level Rebases task has no Mac host, so its route is `engine`. FRI-22's engine-only `rebase_mr` step handles it, and no agent ever runs for it (05 FR-22).

The queue skips `engine` tasks without a log line or a note. This silent skip is deliberate:
- These tasks are the engine's own work, which an `after` step in FRI-11's precheck framework does.
- A log line on every pump (every 5 seconds) would flood the log.
- Mike still sees the task through its own status, notes and children.

### Start errors (`engine/src/queue/start-errors.ts`)

```typescript
export type StartErrorKind = 'head-moved' | 'transient' | 'escalate';
export function classifyStartError(err: unknown): { kind: StartErrorKind; message: string };
export const START_FAILURE_LIMIT = 3;
export const TRANSIENT_DELAY_MS = 10 * 60_000;
export const HEAD_MOVED_DELAY_MS = 2 * 60 * 60_000;
```

| Error thrown by `HostLauncher.run` | Kind |
|---|---|
| `MrHeadMovedError` | `head-moved` |
| `CommandFailedError` (git fetch), `GitLabRateLimitedError`, `GitLabHttpError` with status ≥ 500, `FolderInUseError`, a `fetch` `TypeError` | `transient` |
| `WorktreeDirtyError`, `UnknownRepoError`, `CloneMismatchError`, other `WorkspaceError`s, `HostNotAllowedError`, `TaskPromptValuesError`, `JobSnapshotError`, `JobVersionUnavailableError`, `AgentEnvError`, `TokenMissingError`, `GitLabNotFoundError`, and anything else | `escalate` |

The queue handles each kind as follows:
- `escalate`: `tasks.escalate(handle, 'The run could not start: ' + message)`.
- `head-moved` and `transient`: defer the task in memory. The deferral releases when its delay has passed or when `task.prompt` changes, whichever comes first. A precheck that records the new head replaces the prompt, so the task runs again at once.
- Each deferral adds 1 to a failure count for the task. At `START_FAILURE_LIMIT` failures in a row, the task escalates with "Friday could not start the run 3 times. The last error: <message>". The count resets when a run actually starts, which means `run` returns a report.
- A deferral writes no note. The cause is transient and logged at `warn`, and the limit makes a lasting problem visible to Mike.

### Usage pause (`engine/src/queue/usage.ts`)

```typescript
export const USAGE_DEFAULT_PAUSE_MS = 60 * 60_000;
export function usagePauseUntil(signal: UsageLimitSignal, now: Date): Date;
```

The result is `signal.resetsAt` when that time is after `now`. Otherwise, when the reset is missing or already past, it is `now + 1h` (02 FR-17). Both `timed` and `credits` signals pause the queue. FRI-10 escalates a `credits` task, and the pause keeps the other runs from failing the same way.

### Controls (`engine/src/queue/controls.ts`)

```typescript
export function engineStateOf(p: PersistedEngineState, now: Date): { state: EngineState; usage_paused_until: string | null };
export function controlsFor(state: EngineState): ApiControl[];
export class EngineControls {
  constructor(deps: { store: Store; queue: RunQueue; clock: Clock; log: Logger });
  view(): EngineControlView;
  pause(): EngineControlView;
  resume(): EngineControlView;
  stop(): Promise<EngineControlView>;
  noteUsageLimit(signal: UsageLimitSignal): void;   // the queue calls this
  usagePausedUntil(): Date | null;                  // clears an expired pause
}
```

`engineStateOf` maps the persisted state to the API state:

| Persisted `control` | Usage pause | API state |
|---|---|---|
| `stopped` | any | `stopped` |
| `paused` | any | `paused` |
| `running` | `usage_paused_until > now` | `paused_usage` |
| `running` | none or past | `running` |

`usage_paused_until` is returned only in the `paused_usage` state.

`controlsFor` gives the allowed controls for each state, matching FRI-2's fixtures:

| State | Controls |
|---|---|
| `running` | `pause`, `stop` |
| `paused_usage` | `pause`, `stop` |
| `paused` | `resume`, `stop` |
| `stopped` | `resume` |

How each control works:
- A control that the current state allows, or that is already in effect, goes ahead. A control that is neither throws `EngineControlNotAllowedError`. The only such case is `pause` while `stopped`, with the message "The engine is stopped. Resume it first." FRI-13 maps that error to `not_allowed`.
- `pause()` calls `store.engine.setControl('paused')` and logs `info`. Running agents finish (02 FR-15). The scheduler already skips cycles when control is not `running` (FRI-11).
- `stop()`:
  1. `setControl('stopped')`. This is persisted before any agent is ended, so a crash during Stop still comes back stopped.
  2. `queue.abortAll('stop')`. FRI-10 maps that reason to the outcome `stopped` and escalates the task with "Stopped by Mike."
  3. `await queue.idle(STOP_WAIT_MS = 15_000)`, which gives FRI-1's SIGTERM-then-SIGKILL time to finish.
  4. Return the view.
- `resume()` calls `setControl('running')`, then `queue.wake()`. It never clears an active usage pause, because the engine does not retry before the reset (02 FR-17). The state then shows `paused_usage`.
- `noteUsageLimit` computes `until = usagePauseUntil(...)` and keeps the later of `until` and any stored pause. It calls `setUsagePause(iso)` and logs at `warn` with the signal's `kind` and `source`.
- `usagePausedUntil()` returns the stored time when it is in the future. When the stored time has passed, it calls `setUsagePause(null)`, logs "usage pause ended" at `info` and returns null.

All of this lives in `engine_state`, so it survives a restart (02 FR-15, AC-6).

### Queue (`engine/src/queue/queue.ts`)

```typescript
export const QUEUE_TICK_MS = 5_000;
export const BARTLEBY_RUN_LIMIT = 1;
export const CLOSED_RUN_GRACE_MS = 2 * 60_000;
export interface RunQueueDeps {
  store: Store; jobs: JobLibrary; settings: EngineSettingsCache; clock: Clock; log: Logger;
  launchers: Partial<Record<Host, HostLauncher>>;
  controls?: EngineControls;                  // set by attachControls; breaks the constructor cycle
}
export class RunQueue {
  constructor(deps: RunQueueDeps);
  attachControls(c: EngineControls): void;
  start(): void;                              // first pump now, then every QUEUE_TICK_MS
  wake(): void;                               // schedule a pump; coalesces
  pump(): Promise<void>;                      // public for tests
  running(): QueueRunning;
  activeHandles(): string[];
  stopTasks(handles: readonly string[], reason?: 'cancelled'): void;
  abortAll(reason: StopReason): void;
  idle(timeoutMs?: number): Promise<void>;
  stop(): Promise<void>;                      // engine shutdown: abortAll('shutdown'), wait, end the loop
}
```

In-memory state:
- `active: Map<handle, { host, controller: AbortController, done: Promise<void> }>`
- `deferred: Map<handle, { until: Date; prompt: string }>`
- `failures: Map<handle, number>`
- `warned: Set<string>`, for messages logged once

Only one pump runs at a time. A `wake()` that arrives during a pump sets a flag, and one more pump follows.

`pump()` steps:
1. Backstop for closed tasks: for each active run whose task `tasks.find(handle)` is closed, with `closed_at` more than `CLOSED_RUN_GRACE_MS` ago, abort it with `'cancelled'`. The grace period lets a run that called `finish_task` exit by itself.
2. Return if `store.engine.get().control !== 'running'` (02 FR-15), or if `controls.usagePausedUntil()` is not null (02 FR-17).
3. `limits = { mac: settings.current().run_limits.mac, bartleby: BARTLEBY_RUN_LIMIT }`. The Mac limit is read on every pump, so a change in Settings applies on the next pump (02 FR-18). Bartleby runs one task at a time and has no setting (D-38). If `current()` throws, log the error once and return.
4. `candidates = store.tasks.listRunnable()`, which is `new` and `approved`, oldest first. Agent-created tasks are not in that list until Mike approves them (02 FR-23). Then drop tasks that are already active, and tasks whose deferral is still in effect.
5. Group the candidates by `routeTask`:
   - `refuse`: escalate the task with the message.
   - `engine`: skip.
   - `run`: go on to step 6.
6. For each `run` task, in order:
   - If `!jobs.runnable(task.job)`, skip the task. Unless `store.handled.get(task.job, 'queue-wait:' + handle)` exists, append the note "Friday cannot run this task yet: the <job> job has no valid job.md." and mark it, so the note is added once (FRI-8 ask).
   - Count it as waiting for its host.
7. For each host that has waiting tasks:
   - `launcher = launchers[host]`. When there is none, log once at `warn` ("No <host> launcher is installed; its tasks wait as new.") and skip the host.
   - `reason = await launcher.ready(waiting)`. When it is not null, log once per distinct reason at `error` and skip the host.
   - After this `await`, check step 2 again, because Stop or Pause may have arrived meanwhile.
8. Dispatch in the original order while `activeCount(host) < limits[host]`:
   - `job = jobs.job(task.job)`. If it is null, skip the task: the job lost its good version during the pump.
   - `isRetry = store.runs.last(handle)?.outcome === 'interrupted'`.
   - Add the run to `active` before any `await`.
   - Call `launcher.run({ task, job, isRetry, signal })`.
   - Tasks over the limit stay `new` (02 FR-18).

Each run has a completion handler, which runs in `finally`, removes the run from `active` and calls `wake()`:
- `report === null` (shutdown): no action.
- `report`: clear the failure count. If `report.usageLimit` is set, call `controls.noteUsageLimit(report.usageLimit)`. FRI-10 has already requeued or escalated the task, including the budget cap (02 FR-16).
- A thrown error: handled by `classifyStartError`, as described above. If `escalate` or `requeue` itself throws `ClosedTaskError`, that is logged at `info` and ignored, because the task closed meanwhile.

Other methods:
- `stopTasks(handles, 'cancelled')` aborts the active runs among the handles. FRI-13 calls it after Done or Dismiss.
- `abortAll(reason)` calls `controller.abort(reason)` on every active run. The signal reason is FRI-10's `StopReason`.
- `start()` runs one pump, then `repeat(clock, QUEUE_TICK_MS, () => this.pump(), stopSignal)`. That loop also ends usage pauses on time and retries Bartleby once it is reachable again.
- `stop()` aborts the loop, calls `abortAll('shutdown')` and waits for every run to finish. With `'shutdown'`, FRI-10 leaves the run open, so the next start retries it.

### Mac host (`engine/src/queue/mac-host.ts`)

```typescript
export class MacHost implements HostLauncher {
  readonly host = 'mac';
  constructor(deps: { launcher: MacRunLauncher | null; problem: () => string | null });
  ready(): Promise<string | null>;   // problem() ?? (launcher ? null : 'Mac runs are not set up')
  run(req: HostRunRequest): Promise<RunReport | null>;   // launcher.run({ task, job, isRetry, signal })
}
export function resolveClaudeBin(pathEnv?: string): string | null;   // first executable `claude` on PATH, then ~/.local/bin/claude
```

`problem()` returns the first of these that holds:
- FRI-11's `workspaceProblem` (FRI-11 ask: no Mac task while it is set)
- "Claude Code was not found on the engine's PATH." when `claudeBin` is null
- "Friday's MCP server command is not set up yet." when no `mcpLaunch` was given (FRI-14 supplies it)

So Mac tasks wait as `new`, the engine logs the reason at `error`, and the engine itself keeps running.

### Restart recovery (`engine/src/queue/recovery.ts`)

```typescript
export const RETRY_NOTE = 'The engine restarted while this task was running. Friday will run it once more.';
export const RETRY_FAILED_NOTE = "The engine restarted during this task's retry too, so Friday stopped retrying it.";
export function recoverInterruptedRuns(store: Store, log: Logger): { requeued: string[]; escalated: string[] };
```

It runs once at start, before the queue starts:
- `store.runs.markInterrupted()` (01 Reliability).
- Then, for each run whose task is still open:
  - If `run.is_retry` is set: `escalate(task, RETRY_FAILED_NOTE)`.
  - Otherwise: `requeue(task, RETRY_NOTE)`.
- The next start of a requeued task has `is_retry` set, because `runs.last` shows `interrupted`.

A retry that fails in any other way is escalated by FRI-10's outcome rules, so a task is retried once at most (02 FR-19, AC-10). The `is_retry` flag is read from the store, not kept in memory, so a second restart before the retry starts does not grant a second retry.

### Composition (`engine/src/engine.ts`)

`EngineOptions` gains:
- `claudeBin?: string | null`: the default is `resolveClaudeBin()`.
- `mcpLaunch?: McpLaunch | null`: the default is null until FRI-14.
- `launchers?: Partial<Record<Host, HostLauncher>>`: replaces the defaults in tests.

FRI-11 step 9 becomes:
1. `await sweepRunFiles()`, then `recoverInterruptedRuns(store, log)`, both before any run can start (FRI-10 ask).
2. `bindings = new RunBindings()`.
3. `mac = claudeBin && mcpLaunch ? new MacRunLauncher({ store, folders: workspace.folders, bindings, log, settings: () => settings.current(), claudeBin, mcpLaunch }) : null`.
4. `queue = new RunQueue({ ..., launchers: opts.launchers ?? { mac: new MacHost({ launcher: mac, problem }) } })`.
5. `controls = new EngineControls({ ... })`, then `queue.attachControls(controls)`, then `queue.start()`.
6. The scheduler's `onCycle` (created in step 8) calls `queueRef?.wake()`.

FRI-17 adds `bartleby` to the default launchers. `stop()` gains `await queue.stop()` as its first step after the stop signal aborts, so runs end before the scheduler and the store close.

## Error Handling
- A start failure is classified as above: escalate at once, or defer and escalate after 3 failures in a row. Nothing is dropped.
- A route refusal (the host is not allowed for the job) → escalated with the message.
- A job with no good version → the task waits as `new`, with one note.
- A missing launcher, or a launcher that is not ready → the task waits as `new`, with one `error` or `warn` log per distinct reason. The task is not escalated:
  - Bartleby being down is FRI-17's 24-hour rule (03 FR-20).
  - A broken Mac setup is an engine problem, which `friday status` and the log show, not a task problem.
- `pause` while stopped → `EngineControlNotAllowedError`.
- A store error inside a pump → logged at `error`, and that pump ends. The tick loop tries again. A failure in the completion handler is logged at `error` and never rejects `done`.
- `ClosedTaskError` while requeueing or escalating → logged at `info`, because the task was closed meanwhile.

## Unit Test Specifications
All tests use `node:test` with `node:assert/strict`, `tempRoot()`, `testStore()`, `FakeClock`, a real `JobLibrary` over `makeCheckout()`, and `EngineSettingsCache` with an injected loader.

`FakeLauncher(host)` records each request. Its `run` returns a promise that the test settles with `finish(handle, report)` or `fail(handle, err)`. It resolves null when the signal aborts with `'shutdown'`, and it resolves a `stopped` report on `'stop'` or `'cancelled'`, escalating the task with "Stopped by Mike." on `'stop'`, as FRI-10 does. Its `ready()` result can be set.

### Queue (`queue.test.ts`)
| Case | Expected |
|---|---|
| Mac limit | 3 job tasks, Mac limit 2 → 2 runs start, the third stays `new`; after one finishes, the third starts |
| Limit edit applies | the loader returns a Mac limit of 1 → with 1 run active, no new run starts on the next pump |
| Hosts independent | Bartleby busy at its limit of 1 → a Mac task still starts |
| Bartleby one at a time | 2 waiting `run_host: 'bartleby'` tasks and a Mac limit of 4 → one Bartleby run starts, the second stays `new` until it finishes; no settings value changes this |
| Agent task waits | an agent-created ad-hoc task → no run; after `tasks.approve` and `wake()` → one run |
| Mike's task runs at once | a Mike-created ad-hoc task → a run on the first pump |
| Ad-hoc on Bartleby | `run_host: 'bartleby'` → request goes to the Bartleby launcher with `job.key === 'ad-hoc'` |
| No Bartleby launcher | the same task with only a Mac launcher → stays `new`, one `warn` log over several pumps |
| Not ready | `ready()` returns "unreachable" → no run, one `error` log |
| Rebases parent | a top-level `rebases` task → never dispatched, no note |
| Job not runnable | `reviews` job.md missing → task `new`, the note appears once over three pumps |
| Head moved | `run` throws `MrHeadMovedError` → task `new`, no note; no retry within 2 h; a `setPrompt` releases it at once |
| Transient limit | `CommandFailedError` three times (advancing 10 min) → the third escalates with "Friday could not start the run 3 times." |
| Escalating error | `JobSnapshotError('x')` → `needs feedback`, note "The run could not start: x" |
| Budget cap | a report with `outcome: 'budget_cap'` (FRI-10 escalated) → no pause, the task stays escalated |
| Closed while running | the task closed via `tasks.close` while active, advance 2 min → aborted with `'cancelled'` |
| stopTasks | `stopTasks([h])` → aborted at once with `'cancelled'` |
| Retry flag | the last run's outcome is `interrupted` → `isRetry: true` |
| Shutdown | `queue.stop()` with 2 active → both signals aborted with `'shutdown'`, `stop()` resolves after both |

### Routing (`queue-routing.test.ts`)
| Case | Expected |
|---|---|
| Reviews, null | `run` on `mac` |
| Rebases, null | `engine` |
| Rebases child, bartleby | `run` on `bartleby` |
| Pipelines, bartleby | `refuse`, the message names the job and Bartleby |
| Ad-hoc, null and bartleby | `mac` and `bartleby` |

### Controls (`queue-controls.test.ts`)
| Case | Expected |
|---|---|
| Pause lets a run finish | pause with 1 active → the run's signal is not aborted, no new run starts, finishing it leaves the task as FRI-10 set it |
| Stop ends runs | stop with 2 active (Mac and Bartleby) → both aborted with `'stop'`, both tasks `needs feedback` with "Stopped by Mike.", `stop()` resolves after both |
| Survives restart | `stop()`, reopen the store, new queue and controls → state `stopped`, no run starts; same for `pause` → `paused` |
| Resume | from `stopped` → `running`, a waiting task starts |
| Pause while stopped | throws `EngineControlNotAllowedError` |
| Idempotent | pause twice and stop twice → no error |
| State table | each row of the `engineStateOf` table and its `controlsFor` result |
| Running counts | `view().running` equals active runs per host |

### Usage (`queue-usage.test.ts`)
| Case | Expected |
|---|---|
| Reported reset | a report with `resetsAt` at now + 3 h → state `paused_usage` until then, no run starts at now + 2 h 59 min, a waiting task starts at now + 3 h and the stored pause is cleared |
| No reset | `resetsAt: null` → the pause lasts exactly one hour |
| Past reset | `resetsAt` before now → one hour |
| Later wins | a second signal with an earlier reset → the stored time is unchanged |
| Resume does not clear | `resume()` during a usage pause → state stays `paused_usage` |
| Survives restart | reopen during a pause → still `paused_usage` |
| Credits | `kind: 'credits'` → paused one hour |

### Recovery (`queue-recovery.test.ts`)
| Case | Expected |
|---|---|
| First interruption | an open run, then `recoverInterruptedRuns` → the run is `interrupted`, the task is `new` with `RETRY_NOTE`, and the next dispatch has `isRetry: true` |
| Retry interrupted | the retry run (started with `is_retry`) is left open, then recover → `needs feedback` with `RETRY_FAILED_NOTE` |
| Retry fails | the retry's report escalates (FRI-10) → no third run |
| Two restarts before retry | recover, then recover again with no run started → still `new`, and the next run is a retry |
| Closed task | the open run's task was cancelled → untouched |

### Mac integration (`queue-mac.test.ts`)
This uses the real `MacRunLauncher` with FRI-10's `fakeClaude`, FRI-9's git fixtures and `mcpLaunch` set to `/bin/echo`.
- Stop kills the agent: the fake holds (`holdUntil`), `controls.stop()` → the process group ends, the run outcome is `stopped`, the task is `needs feedback` with "Stopped by Mike."
- A simulated usage limit: the fake prints FRI-10's `rate-limited` fixture → the task is `new`, the state is `paused_usage` until the fixture's `resetsAt`, and a second task does not start before that time.
- Budget: the `budget` fixture → the task is `needs feedback`, and its note names the budget and the cost.

### Other tests
- `queue-imports.test.ts`: no file under `src/queue/` imports `node:child_process`, `../exec.js` or `runs/claude-args.js`.
- `engine-start.test.ts`:
  - `startEngine` with an open run in the store → the task is requeued before the first pump, and the run folders are swept.
  - `stop()` aborts active runs with `'shutdown'` and leaves their runs open.
  - With no `mcpLaunch`, a Mac task stays `new` and one `error` is logged.

## Notes
- Commit and MR title: `feat(engine): add the run queue, engine controls and restart recovery`.
- Build check: from `engine/`, run `npm run check`.
- No queue, control state or host-adapter mechanism exists yet in the Friday repo. This item uses FRI-3's `engine_state` and FRI-11's `repeat` and `Clock`, and does not add a second loop mechanism.
- The queue is the only caller of `HostLauncher.run`. The scheduler never starts agents (FRI-11), so 02 AC-5 still holds.
- A usage-limited task that FRI-10 requeued runs again after the reset. That is not counted as a retry under 02 FR-19.
- `ready()` is called on every pump while a host has waiting tasks. FRI-17 should cache its SSH reachability check, for about one cycle.

## Cross-plan notes
- FRI-10 (followed): `sweepRunFiles()` runs at start, and the signal reasons are `'stop'`, `'cancelled'` and `'shutdown'`. The listed Phase A errors escalate. The queue pauses on `RunReport.usageLimit`, using `resetsAt` or one hour.
- FRI-11 (followed): the queue is added to `startEngine` after the scheduler, with its fields on `EngineContext`, and it wakes from `onCycle`. This item owns the writes of `engine_state` control. No Mac task runs while `workspaceProblem` is set.
- FRI-8 (followed): tasks of a non-runnable job are not dispatched. They wait as `new`, with one note, recorded by a `queue-wait:<handle>` handled marker.
- FRI-9 (followed, extended): `MrHeadMovedError` requeues. The task stays `new`, with a deferral and no note. Dirty worktree, unknown repo and mismatched clone escalate. Extension: git and network failures defer, and escalate after 3 failures in a row.
- FRI-3 (extended, BACKWARD): a migration adds `tasks.run_host`, and `TaskRecord` and `NewTaskInput` gain `run_host`. Nothing else in FRI-3 changes.
- FRI-4 (deviation in use): the queue does not use `defaultHost`. A task with no `run_host` runs on the Mac when its job allows the Mac, and is otherwise engine-handled. So a top-level Rebases task never starts an agent.
- Ask: to FRI-13: serve `controls.view()`, `pause()`, `resume()` and `await stop()` for `engine.*`. Map `EngineControlNotAllowedError` to `not_allowed`. Call `queue.wake()` after Approve, and `queue.stopTasks(...)` for every task that Done or Dismiss closed (including the `changes` from a cancel cascade).
- Ask: to FRI-14: `create_task` takes an optional host (`mac` or `bartleby`, default `mac`) and stores it as `run_host`. It refuses a host that is not in the `ad-hoc` entry's hosts. Call `queue.wake()` after Mike creates a task. Export `defaultMcpLaunch()` and make it the default `mcpLaunch` in `startEngine`.
- Ask: to FRI-17: implement `HostLauncher` for `bartleby` and register it in the default launchers:
  - `ready()` does the cached reachability check, and owns the "Waiting for Bartleby" note and the 24-hour escalation. It also returns a reason while Mike has a Bartleby Resume session open, so Bartleby runs wait ("Waiting for Bartleby") under the same 24-hour escalation (D-39). How the engine tells a Resume session is open is FRI-17's design, with the marker FRI-13's Resume command holds.
  - `run()` honors the abort reasons, with a remote stop on `'stop'` and `'cancelled'`.
- Ask: to FRI-21 and FRI-22: create the Bartleby children with `run_host: 'bartleby'`. Leave top-level Rebases tasks with no host, so they stay engine-handled.

## Code Comment Guidelines
Avoid comments in code. Details around why code was written or what it does belong in the git commit, not in the source files. Comments which are absolutely vital (security warnings, "do not edit" notes, a `gitleaks:allow` suppression marker on a fixture value) may be included in the source files. So-called 'step comments', i.e. '// initialize connection', '// provide user name', etc. should never be placed in source files. Never reference a spec, plan, or decision-record ID in a code comment, such as '// per AC-3' or '// see D-10'. The ID means nothing to a reader without that document open, and that context belongs in the plan or the git commit, not the source file. This rule applies equally to test names and descriptions (`it('...')`, `describe('...')`). Name the behavior under test, never the criterion or plan ID.

## Revision 2026-12-13

- D-38: Bartleby runs one task at a time with no editable limit. The queue uses a fixed `BARTLEBY_RUN_LIMIT = 1`; only the Mac limit comes from Settings (`run_limits.mac`). Updated the summary and pump step 3, and added the "Bartleby one at a time" test.
- D-39: the FRI-17 ask now says `ready()` also holds Bartleby runs ("Waiting for Bartleby", same 24-hour escalation) while Mike has a Bartleby Resume session open. The queue itself needs no change: it already skips a host whose `ready()` returns a reason.
