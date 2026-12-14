# Implementation Plan: FRI-13 — Engine local API server

## Executive Summary
This plan builds the engine's front door. The engine listens on a private local socket that only Mike's user can open. The app and the `friday` command ask it for the task lists, a task's details, the engine's state and the settings, and tell it to mark a task Done, Dismiss it, Approve it, pause or stop the engine, or change a job setting. The engine makes every decision itself: which buttons a task has, whether a change is allowed, and the exact Terminal command that resumes a task's session on the Mac or on Bartleby. The app only shows what it is given. The questions and answers follow the contract that FRI-2 defined.

## Spec Context
01 Architecture says the app holds no business rules and sends every action through the engine. This item serves FRI-2's 16 methods and owns every rule in FRI-2's Methods table: list sets and order, the default 7-day range and the name search (04 FR-2, FR-3), the affordances on each row (04 FR-7, FR-8), Done, Dismiss and Approve (04 FR-7, 02 FR-8, FR-23), the engine controls (04 FR-10, FR-11 through FRI-12), job settings with validation and the next three run times (06 FR-12 to FR-14), engine settings (04 FR-16), and the Resume command built from a run record for either host (02 FR-6, 03 FR-19, 04 FR-6).

Catalog item: FRI-13 — Engine local API server
Specification section: 01 Architecture; 02 FR-3, FR-6, FR-8, FR-15, FR-17, FR-18, FR-23; 03 FR-14, FR-19; 04 FR-2, FR-3, FR-5 to FR-8, FR-10, FR-11, FR-16; 06 FR-12 to FR-14
Acceptance criteria addressed: 04 AC-7 — Settings apply (engine side). The server also gives the engine side of 04 AC-1, AC-3 and AC-5, and of 02 AC-9 for app text, which FRI-24a and FRI-25 verify in the app.

Constraints observed:
- 04 DO-NOT-2: every row carries its `actions` and `awaiting_approval`, and the status carries its `controls`. Lists are returned in display order, and the handled range defaults on the engine. Done, Dismiss, Approve and Resume are refused unless the row's own `actions` list holds that action, so the app's buttons and the engine's rules come from one function (`actionsFor`).
- 06 DO-NOT-2: `JobView` is built on every call from `JobLibrary.status(key)` (the last good `job.md`). `jobs.setField` writes only `job.md` through FRI-4's `setJobField`. Nothing about jobs is written to the store.
- 06 DO-NOT-1: only the six fields of `JobFieldChange` can be written. The contract schema refuses any other field before a handler runs.
- 01 DO-NOT-1 to DO-NOT-3: no method touches GitLab. `tasks.approve` approves a Friday task, not an MR.
- 01 DO-NOT-6: no method takes or returns a token. Test fixtures hold no secrets.
- 01 DO-NOT-4, DO-NOT-5, DO-NOT-7, DO-NOT-8, 04 DO-NOT-1: not touched. The server starts no agent, and the socket lives in the folder 03 FR-5 already denies to `mac-reader`.

## Dependencies
- Blocked by: FRI-2 (schema, `parseRequest`, `checkResult`, `violationResponse`, `ContractViolation`, `LineDecoder`, `encodeMessage`, `MessageTooLargeError`, `TruncatedMessageError`, `apiSocketPath`, `EngineClient`, `MethodName`, `ParamsOf`, `ResultOf`, `API_VERSION`), FRI-12 (`EngineControls`, `EngineControlNotAllowedError`, `RunQueue.wake`, `RunQueue.stopTasks`).
- Uses: FRI-1 (`ensureDir`, `appSupportDir`, `expandHome`, `Logger`, `tempRoot`), FRI-3 (`Store`, `TaskRecord`, `RunRecord`, `ActionRow`, `JOB_LABELS`, the store errors, `testStore()`), FRI-4 (`jobDefinition`, `editableFields`, `JOB_KEYS`, `jobFolder`, `jobNextRuns`, `checkJobField`, `setJobField`, `loadEngineSettings`, `updateEngineSetting`, `toEngineSettingsView`, `resolvedCheckout`, the `JobConfigError` classes, `makeCheckout`), FRI-6 (`ActionRow.detail`, `parseMrRef`), FRI-8 (`JobLibrary.status`, `reload`, `refresh`), FRI-9 (`WorkFolders.exists`), FRI-11 (`startEngine`, `EngineContext`, `Clock`, `FakeClock`, `EngineSettingsCache`, `Scheduler`).
- Blocks: FRI-14 (adds `mcp.*` methods to this server), FRI-15 (`friday status|pause|resume|stop`), FRI-23 onward (the app's only source).
- POC reference: the POC has no IPC. Its Resume (`plugins/friday/src/inbox.ts:162-177`) is ported as a pure string builder: the `shq` quoting at `:162`, `cd <cwd> && claude --resume <id>` at `:170`, and the `ssh -t <host> 'sudo -u <user> -H bash -lc …'` wrapper at `:173`. The `osascript` call at `:174-175` is not ported, because the app opens Terminal (FRI-24b). The MR URL shape comes from `inbox.ts:51`, and the Shortcut story URL from `qw.ts:114`. The Bartleby defaults (`bartleby.local`, `quickwin`) come from `config.ts:64-65`.

## File Changes

### New Files
- `engine/src/api/server.ts` — `ApiServer`: socket lifecycle, framing, per-connection dispatch.
- `engine/src/api/handlers.ts` — `createHandlers(deps)`: one handler per method.
- `engine/src/api/views.ts` — `toTaskRow`, `toTaskLink`, `toTaskDetail`, `toRunSummary`, `toActionRecord`, `actionsFor`, `refUrl`, `notesFirstLine`, `toJobView`, `handledRange`.
- `engine/src/api/resume.ts` — `buildResumeCommand`, `shellQuote`, `BartlebyResumeTarget`.
- `engine/src/api/errors.ts` — `ApiRefusal`, `toApiError`, `ApiSocketInUseError`.
- `engine/src/version.ts` — `ENGINE_VERSION`.
- `engine/test/support/api.ts` — `testApi()`.
- `engine/test/api-server.test.ts`, `api-tasks.test.ts`, `api-jobs.test.ts`, `api-engine.test.ts`, `api-resume.test.ts`, `api-views.test.ts`, `api-settings-apply.test.ts`.
- `contract/fixtures/jobs.list/no-good-version.json`.

### Modified Files
- `contract/friday-api.schema.json` — `ActionRecord` gains `detail: string | null`. `JobView.settings` becomes `JobFields | null`. See Cross-plan notes.
- `contract/fixtures/tasks.get/parent-with-children.json`, `tasks.get/bartleby-child.json` — add `detail` to each action record.
- `engine/src/api/generated/contract-types.ts` — regenerated with `npm run gen:api`.
- `engine/src/engine.ts` — step 10 starts the API server; `EngineContext.api`; `EngineOptions.api`; the stop order.
- `engine/test/engine-start.test.ts` — socket created at start and removed at stop.

## Implementation Details

### Server (`engine/src/api/server.ts`)

```typescript
export type Handler<M extends MethodName> = (params: ParamsOf<M>, call: CallContext) => Promise<ResultOf<M>>;
export type Handlers = { [M in MethodName]: Handler<M> };
export interface CallContext { request: ApiRequest }   // FRI-14 reads its run-binding field from here
export interface ApiServerOptions {
  handlers: Handlers; log: Logger;
  socketPath?: string;               // default apiSocketPath()
  maxConnections?: number;           // default 32
  drainMs?: number;                  // default 5_000
}
export class ApiServer {
  constructor(opts: ApiServerOptions);
  start(): Promise<void>;
  stop(): Promise<void>;
  readonly socketPath: string;
  connections(): number;
}
```

`start()`:
1. `ensureDir(path.dirname(socketPath))`, then `chmod` the folder to `0o700`. The folder may predate this item with a wider mode.
2. Handle an existing path with `lstat`:
   - Not a socket: throw `ApiSocketInUseError("<path> exists and is not a socket")`. A file that is not the engine's is never deleted.
   - A socket that accepts a connection within 500 ms: throw `ApiSocketInUseError` ("another process is serving <path>").
   - A socket that refuses (`ECONNREFUSED`): it was left by a crash, so `unlink` it.
3. `net.createServer()`, `server.maxConnections = maxConnections`, `listen(socketPath)`, then `chmod(socketPath, 0o600)`. Between `listen` and `chmod` the socket is reachable only through the `0700` folder, so no other user can open it.
4. Log `info` "api listening" with the path.

Per connection:
- A `LineDecoder(MAX_MESSAGE_BYTES)`. Lines are handled one at a time through a per-connection promise chain, so responses keep request order (FRI-2 Transport).
- `handleLine(line)`:
  1. `req = parseRequest(line)`. A `ContractViolation` gives `violationResponse(v)`.
  2. `result = await handlers[req.method](req.params, { request: req })`.
  3. `checkResult(req.method, result)`. The server never answers outside the contract. A failure here is an engine bug: log `error` and answer `engine_error`.
  4. Write `encodeMessage({ v: 1, rid: req.rid, ok: true, result })`.
  5. Any thrown error is answered with `{ v: 1, rid: req.rid, ok: false, error: toApiError(err, log) }`.
  6. `encodeMessage` throwing `MessageTooLargeError` answers `engine_error` "The answer is too large to send. Narrow the date range or search."
- `MessageTooLargeError` from `push` writes one `bad_request` response with `rid: null`, "The request is larger than 4 MiB.", then ends the socket.
- `TruncatedMessageError` on `end` is logged at `warn` (the client closed mid-message). There is no one to answer.
- Socket errors (`EPIPE`, `ECONNRESET`) are logged at `debug` and destroy that connection only.

`stop()`: `server.close()`, then wait for each connection's chain up to `drainMs`, then destroy every socket, `unlink` the socket path (ignoring `ENOENT`), and log `info`. A second call returns the first promise.

### Errors (`engine/src/api/errors.ts`)

```typescript
export class ApiRefusal extends Error {
  constructor(readonly code: 'not_found' | 'not_allowed' | 'invalid_value' | 'engine_error', message: string, readonly field: string | null = null);
}
export class ApiSocketInUseError extends Error {}
export function toApiError(err: unknown, log: Logger): ApiError;
```

| Thrown | `code` | `field` |
|---|---|---|
| `ApiRefusal` | its code | its field |
| `TaskNotFoundError` | `not_found`, "Friday has no such task." | null |
| `ClosedTaskError`, `NotAwaitingApprovalError`, `ParentHasOpenChildrenError` | `not_allowed`, the error's message (it names the task) | null |
| `EngineControlNotAllowedError`, `JobFieldNotEditableError` | `not_allowed` | null |
| `JobFileChangedError` | `not_allowed`, "<file> changed while Friday was saving it. Try again." | null |
| `InvalidJobValueError` | `invalid_value` | the change's `field` (`schedule`) |
| `JobFileInvalidError` | `invalid_value`, the problems joined as `line N: message` | the first problem's field, else the change's |
| `JobFileFormatError` | `invalid_value` | the change's field |
| `EngineSettingsError` from `settings.set` | `invalid_value` | the change's `field` (`checkout_path`) |
| `EngineSettingsError` from `settings.get`, `EngineSettingsUnavailableError` | `engine_error`, "settings.json is invalid at <pointer>: <message>" | null |
| `WriterInvariantError` and anything else | `engine_error`, "Friday's engine hit an unexpected error. The engine log has the details." | null |

The handlers put the change's field on each job or settings error before rethrowing, so `toApiError` needs no method context. The catch-all logs the error and its stack at `error`, and the message sent to the client is fixed text. An unexpected error message could contain anything, such as a SQLite detail, and the names-only rule (02 FR-3) forbids leaking a numeric id. Store errors are passed through because FRI-3 writes their messages with task names only.

### Views (`engine/src/api/views.ts`)

```typescript
export interface ViewDeps { store: Store; jobs: JobLibrary; checkout: () => string | null }
export function actionsFor(t: TaskRecord, f: { awaiting: boolean; openChildren: boolean; hasSession: boolean; refUrl: string | null }): ItemAction[];
export function toTaskRow(d: ViewDeps, t: TaskRecord): TaskRow;
export function toTaskLink(t: TaskRecord): TaskLink;
export function toTaskDetail(d: ViewDeps, t: TaskRecord): TaskDetail;
export function toRunSummary(r: RunRecord): RunSummary;
export function toActionRecord(a: ActionRow): ActionRecord;
export function refUrl(ref: string, checkout: string | null): string | null;
export function notesFirstLine(notes: string): string;
export function toJobView(d: ViewDeps, key: JobKey, now: Date): JobView;
export function handledRange(q: HandledQuery, now: Date): { from: string; to: string; search: string | null };
export const HANDLED_DEFAULT_DAYS = 7;
export const RUN_OUTCOME_TEXT: Record<RunOutcome, string>;
```

`actionsFor`, the one place item affordances are decided:

```typescript
const a: ItemAction[] = [];
if (f.awaiting) a.push('approve', 'dismiss');
else if (t.status === 'needs feedback') { if (!f.openChildren) a.push('done'); a.push('dismiss'); }
if (f.refUrl) a.push('open');
if (f.hasSession) a.push('resume');
return a;
```

- `awaiting` is `store.tasks.isAwaitingApproval(t)`. `openChildren` is any child with an open status. `hasSession` is any run of the task with a `session_id`.
- So Done and Dismiss are offered only on "Friday Needs Me" items (04 FR-7). Handled rows get Open and Resume (04 FR-8). Done is left out while children are open (FRI-3 note), because `close` would refuse it.
- Resume needs a run with a session id, not just a run. A run that died before Claude's init event has nothing to resume, and offering a button that always fails would be worse than no button. This narrows 04 FR-6 "every task with a run" to runs that have a session.
- The result matches every FRI-2 fixture row.

`refUrl(ref, checkout)`:
- `parseMrRef(ref)` gives `https://gitlab.com/<project>/-/merge_requests/<iid>`.
- `^sc-(\d+)$` gives `https://app.shortcut.com/metarouter/story/<n>`.
- `^jobs/[a-z0-9._-]+(/job\.md)?$` with a checkout gives `pathToFileURL(path.join(checkout, ref)).href`. This covers FRI-8's job-file error items.
- Anything else gives null, and the row has no Open.

`notesFirstLine`: the first line that is not empty and not `[Earlier notes trimmed.]`, trimmed, with a cut at 200 characters ending in `…`. Empty notes give `''`.

`toTaskRow`: `job_name` is `jobs.status(t.job).job?.settings.name ?? JOB_LABELS[t.job]`. `ref_url` is `refUrl(t.ref, checkout())`. The other fields are copied from the record.

`toTaskDetail`: `parent` from `tasks.find(t.parent_handle)`, `children` from `tasks.children`, `runs` from `runs.forTask` (oldest first), and `outward_actions` from `actions.forTask` (oldest first).

`toRunSummary`: `outcome` is `RUN_OUTCOME_TEXT[r.outcome]`, followed by `: <outcome_detail>` when there is a detail, or null for an open run. The texts: `reported` "Reported", `no_report` "Ended without a report", `budget_cap` "Hit the budget cap", `usage_limit` "Stopped by a usage limit", `stopped` "Stopped by Mike", `interrupted` "Interrupted by an engine restart", `failed` "Failed".

`toActionRecord` copies `at`, `action`, `target`, `result`, `reason`, `run_started_at` and FRI-6's `detail`. `scope` is internal and not sent.

`toJobView(d, key, now)`:
- `s = jobs.status(key)`, `def = jobDefinition(key)`. `checkout = d.checkout()`. If it is null, `ApiRefusal('engine_error', 'Friday cannot read its settings file, so it cannot find the job folders.')`.
- `name`: `s.job?.settings.name ?? JOB_LABELS[key]`. `folder`: `jobFolder(checkout, key)`. `job_file`: `<folder>/job.md`.
- `settings`: the six `JobFields` of `s.job.settings`, or null when there is no good version.
- `editable_fields`: `editableFields(def)`, even with no good version. FRI-4's writer only needs the result to be valid, so Mike can repair a broken field from Settings.
- `next_runs`: `jobNextRuns(s.job.settings, now, 3)` as ISO strings, or `[]` with no good version.
- `problem`: `s.problem`.

`handledRange(q, now)`:
- `to = q.to ?? now`, and `from = q.from ?? to − 7 days`.
- `from >= to` throws `ApiRefusal('invalid_value', 'The start of the range must be before its end.', '/from')`.
- `search` is trimmed, and empty becomes null.
- The store's `LIKE` ignores ASCII case only. A non-ASCII name matches case-sensitively. Task names are built from ASCII job labels and refs, so this is accepted and not worked around.

### Resume (`engine/src/api/resume.ts`)

```typescript
export interface BartlebyResumeTarget { sshHost: string; user: string }
export const DEFAULT_BARTLEBY_TARGET: BartlebyResumeTarget = { sshHost: 'bartleby.local', user: 'quickwin' };
export const SESSION_ID_RE = /^[0-9A-Za-z-]{8,64}$/;
export function shellQuote(s: string): string;   // "'" + s.replaceAll("'", "'\\''") + "'"
export const RESUME_MARKER_ENV = 'FRIDAY_RESUME';   // set in a Bartleby Resume session; FRI-17 detects it
export function buildResumeCommand(run: Pick<RunRecord, 'host' | 'folder' | 'session_id'>, handle: string, bartleby: BartlebyResumeTarget): ResumeCommand;
```

```typescript
const local = `cd ${shellQuote(run.folder)} && claude --resume ${shellQuote(run.session_id)}`;
if (run.host === 'mac') return { host: 'mac', command: local };
const held = `cd ${shellQuote(run.folder)} && ${RESUME_MARKER_ENV}=${shellQuote(handle)} exec claude --resume ${shellQuote(run.session_id)}`;
const remote = `sudo -u ${bartleby.user} -H bash -lc ${shellQuote(held)}`;
return { host: 'bartleby', command: `ssh -t ${bartleby.sshHost} ${shellQuote(remote)}` };
```

- A missing session id, a folder that is not absolute, a folder with a newline or NUL, or a session id failing `SESSION_ID_RE` throws `ApiRefusal('engine_error', …)`. The record is corrupt, and that must be loud. `sshHost` and `user` must match `^[A-Za-z0-9._-]+$`, checked at construction.
- The command is one shell line for Terminal's `do script` (FRI-2). The app escapes it for AppleScript.
- Bartleby Resume marker (D-39): the Bartleby command `exec`s `claude` with `FRIDAY_RESUME=<task handle>` in its environment, so the session's own `claude` process holds the marker for exactly as long as the session lives, and it disappears when Mike closes the session or the Terminal window. FRI-17 uses it to tell that a Resume session is open, and holds Bartleby runs ("Waiting for Bartleby") until it is gone. `handle` must match FRI-3's handle pattern, else `ApiRefusal('engine_error', …)`. The Mac command carries no marker: Mac runs do not wait for Mac Resume sessions.
- The Mac command resumes from the run's own `cwd`. Claude Code files sessions by working folder, and FRI-10 starts the run in `folder.path` with Mike's `HOME`. The resumed session is Mike's own session with his own settings, which 03 FR-10a allows.

The `tasks.resumeCommand` handler:
1. Build the row. If `resume` is not in `row.actions`: `not_allowed`, "This task has no session to resume."
2. `run` is the newest run with a `session_id`.
3. Mac: if `!(await folders.exists(run.folder))`, `not_allowed`, "This run's folder was removed 7 days after the task closed." (FRI-9's ask).
4. Bartleby: if `deps.bartlebyFolderExists` is set and returns false, `not_allowed` with the same text. Until FRI-17 supplies that check, the command is built without one. This gap is deliberate:
   - The folder lives on another machine, and an SSH round trip per click would slow the app and fail when Bartleby is off.
   - If the folder is gone, the Terminal window shows `cd`'s own error, so the failure is still visible.
   - FRI-17 owns Bartleby retention and is asked to supply the check.
5. Return `buildResumeCommand(run, task.handle, deps.bartleby ?? DEFAULT_BARTLEBY_TARGET)`.

### Handlers (`engine/src/api/handlers.ts`)

```typescript
export interface ApiDeps {
  store: Store; jobs: JobLibrary; settings: EngineSettingsCache; clock: Clock; log: Logger;
  queue: Pick<RunQueue, 'wake' | 'stopTasks'>;
  controls: Pick<EngineControls, 'view' | 'pause' | 'resume' | 'stop'>;
  folders: Pick<WorkFolders, 'exists'>;
  settingsFile?: string;                                    // default engineSettingsPath()
  bartleby?: BartlebyResumeTarget;
  bartlebyFolderExists?: (folder: string) => Promise<boolean>;
}
export function createHandlers(deps: ApiDeps): Handlers;
```

`checkout()` is `resolvedCheckout(settings.current())`, or null when `current()` throws. Rows use it only for `file://` links.

| Method | Body |
|---|---|
| `engine.status` | `{ api_version: API_VERSION, engine_version: ENGINE_VERSION, ...controls.view(), needs_me_count: tasks.listNeedsMe().length }` |
| `engine.pause` / `engine.resume` | `controls.pause()` / `controls.resume()`, then `status()` |
| `engine.stop` | `await controls.stop()`, then `status()` |
| `tasks.needsMe` | `{ items: tasks.listNeedsMe().map(toTaskRow) }` |
| `tasks.handled` | `r = handledRange(params, now)`, then `{ ...r, items: tasks.listHandled(r).map(toTaskRow) }` |
| `tasks.get` | `toTaskDetail(tasks.get(params.task))` |
| `tasks.done` | `requireAction(t, 'done')`, then `res = tasks.close(handle, 'done')` and `stopClosed([res.task, ...res.changes])` |
| `tasks.dismiss` | `requireAction(t, 'dismiss')`, then `res = tasks.cancel(handle, 'Dismissed by Mike.')` and `stopClosed(...)` |
| `tasks.approve` | `requireAction(t, 'approve')`, then `tasks.approve(handle)` and `queue.wake()` |
| `tasks.resumeCommand` | as in Resume above |
| `jobs.list` | `{ jobs: JOB_KEYS.map(k => toJobView(k, now)) }` |
| `jobs.checkField` | `r = await checkJobField(checkout, params, now)`, then `{ next_runs: iso(r.next_runs) }` |
| `jobs.setField` | `await setJobField(checkout, params, now)`, `await jobs.reload(params.job)`, then `toJobView(params.job, now)` |
| `settings.get` | `toEngineSettingsView(await loadEngineSettings(settingsFile))`, read from disk so a broken file is reported |
| `settings.set` | `f = await updateEngineSetting(params, settingsFile)`, `await settings.refresh()`, `await jobs.refresh()` when the field is `checkout_path`, then `toEngineSettingsView(f)` |

- `requireAction(t, a)` builds the row and throws `ApiRefusal('not_allowed', …)` unless `row.actions` has `a`. The messages: done "Only an item that needs you can be marked Done." (with open children: "<name> still has open child tasks."); dismiss "Only an item that needs you can be dismissed."; approve "Only a task an agent created can be approved, and only once." Each handler returns `toTaskRow` of the fresh record.
- `stopClosed(changes)` calls `queue.stopTasks(handles of closed tasks, 'cancelled')`, including a cancel cascade's children and an auto-closed parent (FRI-12's ask).
- For `jobs.*`, the checkout is `resolvedCheckout(settings.current())`. A settings error is `engine_error`.
- The settings changes apply as follows:
  - FRI-12's queue reads `settings.current().run_limits.mac` on every pump, so a Mac limit change applies on the next pump. Bartleby has no limit setting (D-38).
  - FRI-8's library and the scheduler read `job(key)` on every tick, so after `reload`, a schedule change decides the next cycle with no restart (06 AC-1, 04 AC-7).
- `now` is `clock.now()` everywhere.

### Version (`engine/src/version.ts`)

`ENGINE_VERSION` is the `version` field of `engine/package.json`. It is read once with `readFileSync(fileURLToPath(new URL('../../package.json', import.meta.url)))` from `engine/dist/src/version.js`, the same relative-to-dist rule as FRI-2's `schema.ts`. A missing or unparsable file throws at import, naming the path.

### Composition (`engine/src/engine.ts`)

- `EngineOptions.api?: { socketPath?: string; bartleby?: BartlebyResumeTarget } | false`. `false` skips the server, for tests that do not need it.
- Step 10, after FRI-12's queue: `api = new ApiServer({ handlers: createHandlers({ store, jobs, settings, clock, log: log.child('api'), queue, controls, folders: workspace.folders, bartleby }), log: log.child('api'), socketPath })`, then `await api.start()`. A start failure undoes the earlier steps, as FRI-11 states. A second engine is already prevented by FRI-11's lock.
- `EngineContext.api: ApiServer | null`.
- Stop order: abort the stop signal, then `await api.stop()`, then FRI-12's `await queue.stop()`, then the rest of FRI-11's steps. No new command arrives while runs are being shut down.

## Error Handling
- Bad input of any kind → FRI-2's codes through `parseRequest`. The connection stays open.
- An oversized request → `bad_request`, and the connection is closed.
- An action that the row does not offer → `not_allowed`, checked before the store is touched. A race, such as a task closed between list and click, gets the store's error mapped to `not_allowed`.
- A job or settings write that fails validation → `invalid_value` with the field. Nothing is written (FRI-4).
- A socket path that is taken or not a socket → `ApiSocketInUseError` at start, and the engine does not start.
- An off-contract result → logged at `error`, and answered with `engine_error`.
- Any unexpected error → `engine_error` with fixed text. The details and stack go to the log.

## Unit Test Specifications

All tests use `node:test` and `node:assert/strict` under `tempRoot()`, with no plan or requirement IDs in their names. `test/support/api.ts` exports `testApi(opts?)`. It returns `{ client: EngineClient, store, clock: FakeClock, jobs, queue, controls, launcher: FakeLauncher, checkout, settingsFile, folders, close() }`. It uses FRI-3's `testStore()`, FRI-4's `makeCheckout()`, a real `JobLibrary` driven by `refresh()`, FRI-12's `RunQueue` and `EngineControls` with a `FakeLauncher`, a settings file written under `appSupportDir()`, a stub `folders.exists` backed by a `Set`, and a real `ApiServer` on `apiSocketPath()`. All calls go through FRI-2's `EngineClient`, so every request and result is checked against the schema on both ends.

### Server (`api-server.test.ts`)
| Case | Expected |
|---|---|
| Socket mode | after `start()`, the socket is `0600` and its folder is `0700` |
| Stale socket | a leftover socket file with no listener → removed, and the server starts |
| Live socket | a second `ApiServer` on the same path → `ApiSocketInUseError` |
| Not a socket | a plain file at the path → `ApiSocketInUseError`, and the file is untouched |
| Bad line | `not json\n` written raw → `bad_request`, `rid` null; the next valid request on the same socket is answered |
| Order kept | three requests written in one chunk → three responses in request order |
| Oversized | 5 MiB without a newline → one `bad_request` response, then the socket closes |
| Off-contract handler | a handler returning `{}` for `engine.status` → `engine_error`, and an `error` log line |
| Unexpected throw | a handler throwing `Error('row 42 broke')` → `engine_error` with fixed text that does not contain `42` |
| Stop | `stop()` with an open client → the socket file is gone, and the client's next call gets `EngineUnreachableError` |

### Tasks (`api-tasks.test.ts`)
| Case | Expected |
|---|---|
| Needs-me set | an escalated job task, an unapproved agent task, an approved agent task and a `new` job task → only the first two, newest first |
| Handled default | `done-auto` tasks closed 2 days and 9 days ago, plus one `done` → only the first; `from` is `to` minus 7 days |
| Handled search | `search: "ION"` → the task whose name contains `ion` |
| Reversed range | `from` after `to` → `invalid_value`, field `/from` |
| Detail | a parent with two children, one run and two action rows → links, the run's cost and outcome text, and the actions with `detail` |
| Done | on an escalated task → `done`, and the row leaves `tasks.needsMe` |
| Done with open child | → `done` is missing from `actions`, and calling it gives `not_allowed` naming the task |
| Dismiss cascade | dismiss a parent with an active child run → both `cancelled`, and the child's signal aborted with `'cancelled'` |
| Approve | an agent task → `approved`, `awaiting_approval` false, and the launcher receives it after `wake()` |
| Approve a job task | → `not_allowed` |
| Unknown handle | a well-formed handle that does not exist → `not_found` |
| Open link | refs `metarouter/ion!4657`, `sc-47293`, `jobs/reviews/job.md` and `misc` → GitLab, Shortcut, `file://` and no `open` |
| No numeric ids | every response in this file, serialized, has no key `id` or `_id`, and no handle-free number equal to an internal task id |

### Resume (`api-resume.test.ts`)
| Case | Expected |
|---|---|
| Mac | run folder `/Users/mike/Library/Friday/worktrees/tk_x`, session `0b5e…` → `cd '/Users/…' && claude --resume '0b5e…'` |
| Bartleby | → `ssh -t bartleby.local 'sudo -u quickwin -H bash -lc '\''cd …'\'''`, which a `/bin/sh -n` parse accepts, and an `eval` through a stub `ssh` shows the inner command intact, ending `FRIDAY_RESUME='tk_abcdefghijklmnop' exec claude --resume '0b5e…'` |
| Bad handle | handle `tk_x` → `ApiRefusal('engine_error')` |
| Mac has no marker | the Mac command contains no `FRIDAY_RESUME` |
| Quote in folder | a folder with `'` → quoted correctly; the stub shows the exact path |
| Newest session | runs: one with a session, then one without → the command uses the first run's session |
| No session | only a run with a null session → no `resume` in `actions`; the call gives `not_allowed` |
| Folder removed | the Mac folder is not in the `exists` set → `not_allowed` with the retention text |
| Bartleby check | `bartlebyFolderExists` returns false → `not_allowed` |
| Corrupt record | session `a b` → `engine_error` |

### Jobs and settings (`api-jobs.test.ts`)
| Case | Expected |
|---|---|
| List | five jobs in registry order; `ad-hoc` has null `enabled`, `schedule` and `timezone`, and `editable_fields` `mode`, `model`, `budget_usd` |
| Next runs | `reviews` at `*/30 7-17 * * 1-5` in `America/Los_Angeles`, at a fixed clock → three exact instants |
| Disabled | `enabled: false` → `next_runs` empty |
| Check field | `jobs.checkField` with a new schedule → three times, and `job.md` is unchanged on disk |
| Set model | → only the `model` line differs on disk; the view shows the new model at once |
| Bad cron | `schedule: "61 * * * *"` → `invalid_value`, field `schedule`; the file is unchanged |
| Ad-hoc schedule | → `not_allowed` |
| No good version | a broken `job.md` at start → `settings` null, `next_runs` empty, `problem.using_last_good` false, `editable_fields` full |
| Last good shown | a valid file, then a bad edit → the old settings, with `problem.using_last_good` true |
| Settings get | defaults, with the checkout expanded |
| Mac limit | `run_limit_mac` 1 → saved; with one active run, the queue starts no second Mac run on its next pump |
| Bad checkout | a folder with no `jobs/` → `invalid_value`, field `checkout_path`; the file is unchanged |
| Broken settings file | invalid JSON on disk → `settings.get` gives `engine_error` naming the pointer |

### Engine (`api-engine.test.ts`)
| Case | Expected |
|---|---|
| Status | `api_version` 1, `ENGINE_VERSION`, `running`, controls `pause` and `stop`, `needs_me_count` equal to `tasks.needsMe`'s length |
| Pause and resume | state `paused` with controls `resume` and `stop`, then `running` |
| Stop | with an active run → the run is aborted with `'stop'`, the state is `stopped`, and the controls are `resume` |
| Pause while stopped | `not_allowed` |
| Usage pause | `controls.noteUsageLimit` with a reset in 3 hours → `paused_usage` with `usage_paused_until` |

### Views (`api-views.test.ts`)
- `actionsFor`: one case per FRI-2 fixture row, and the `actions` match exactly.
- `notesFirstLine`: empty notes, the trim marker first, a leading blank line, and a 300-character line cut to 200.
- `refUrl`: a nested group `a/b/c!7` and `../etc` (null).
- `RUN_OUTCOME_TEXT` covers every `RunOutcome` value (a compile-time `Record`, plus one runtime check).

### Key scenario: a schedule changed in Settings runs on the next cycle (`api-settings-apply.test.ts`)
Setup: `startEngine` with `tempRoot()`, a `makeCheckout()` whose `reviews` schedule is `0 9 * * 1-5` in `UTC`, a `FakeClock` at Monday 07:00 UTC, a stub `reviews` precheck that counts calls, and FRI-5's fakes.
Action: `callEngine('jobs.setField', { job: 'reviews', field: 'schedule', value: '30 7 * * 1-5' })`, then advance the clock to 07:30 and let one scheduler tick run.
Expected: the response's `next_runs[0]` is 07:30 UTC that day. The precheck ran once at 07:30, with no engine restart. `job.md` differs from before by that one line.

## Notes
- Commit and MR title: `feat(engine): serve the engine API on a local socket`.
- Build check: from `engine/`, run `npm run gen:api` and then `npm run check`.
- There is no existing server, handler or error-mapping mechanism in the repo or the POC (FRI-2 Notes). This item uses FRI-2's framing and validation and adds no second one.
- Each row costs a `children` query and a `runs.forTask` query. The store is local and synchronous, and the lists are small, so no join is added now.
- Socket peers are not checked by uid. The `0600` socket in a `0700` folder limits it to Mike's user, which FRI-2 accepted.
- No secret is involved. The loading, unreachable, error and empty UI states belong to FRI-24a.

## Cross-plan notes
- FRI-2 (extended, BACKWARD):
  - `ActionRecord` gains a required, nullable `detail: string | null`, for FRI-6's ask. The two `tasks.get` fixtures with actions gain it.
  - `JobView.settings` becomes `JobFields | null`, for FRI-8's ask: a job with no good version has no settings to show. Added fixture `jobs.list/no-good-version.json`.
  - Run `npm run gen:api` after both changes. FRI-23 must decode both.
- FRI-2 (interpretation): for `invalid_value` on `jobs.*` and `settings.set`, `field` is the change's field name, as the `bad-cron` fixture shows. For `tasks.handled` it is the pointer `/from`, as the `reversed-range` fixture shows.
- FRI-3 (followed): Done uses `close(handle, 'done')`, and `done` is left out of `actions` while children are open. Dismiss uses `cancel`, and Approve uses `approve`. Lists come from `listNeedsMe` and `listHandled`.
- FRI-6 (followed): action records show `detail`.
- FRI-8 (followed): `JobView` is built from `status(key)`, and `reload(key)` runs after `setJobField`. A job with no good version shows null settings, empty next runs, its problem, and all its editable fields.
- FRI-9 (followed): `exists(run.folder)` is checked before a Mac Resume command, with FRI-9's refusal text.
- FRI-11 (followed): the server is step 10 of `startEngine`. Extension: `api.stop()` runs before FRI-12's `queue.stop()` in the stop order.
- FRI-12 (followed): `engine.*` uses `controls.view/pause/resume/stop`. `EngineControlNotAllowedError` maps to `not_allowed`. `wake()` runs after Approve, and `stopTasks(…, 'cancelled')` runs for every task that Done or Dismiss closed.
- Deviation from 04 FR-6: Resume is offered only when a run has a session id, as explained under Views.
- Ask: to FRI-14: add the `mcp.*` methods to the schema and their entries to `Handlers` (the mapped type makes a missing one a compile error). Read the run binding from `CallContext.request`. Reuse `toTaskRow` and `actionsFor`, so the names-only rule and the affordances stay in one place.
- Ask: to FRI-15: `friday status` prints `engine.status`. `pause`, `resume` and `stop` call the matching methods. An `EngineUnreachableError` means "not running".
- Ask: to FRI-17 (D-39): detect an open Bartleby Resume session by a `quickwin` process whose environment holds `RESUME_MARKER_ENV` (import it from `engine/src/api/resume.ts`); while one exists, `ready()` returns "Waiting for Bartleby" under the existing 24-hour escalation, and the process sweep does not run. The detection method on Bartleby (for example the runner reading `/proc/<pid>/environ` as `quickwin`) is FRI-17's design.
- Ask: to FRI-17: pass `bartleby: { sshHost, user }` from its settings section into `EngineOptions.api`, replacing the POC defaults `bartleby.local` and `quickwin`. Supply `bartlebyFolderExists`, from its own record of kept run folders and with no SSH call per click, so Resume refuses a removed folder.
- Ask: to FRI-23 and FRI-24b: decode `ActionRecord.detail` and a null `JobView.settings`. Show the Resume `command` in Terminal as given. Show `ApiError.message` on the row as given.

## Code Comment Guidelines
Avoid comments in code. Details around why code was written or what it does belong in the git commit, not in the source files. Comments which are absolutely vital (security warnings, "do not edit" notes, a `gitleaks:allow` suppression marker on a fixture value) may be included in the source files. So-called 'step comments', i.e. '// initialize connection', '// provide user name', etc. should never be placed in source files. Never reference a spec, plan, or decision-record ID in a code comment, such as '// per AC-3' or '// see D-10'. The ID means nothing to a reader without that document open, and that context belongs in the plan or the git commit, not the source file. This rule applies equally to test names and descriptions (`it('...')`, `describe('...')`). Name the behavior under test, never the criterion or plan ID.

## Revision 2026-12-13

- D-38: the settings note now says FRI-12 reads only `run_limits.mac`; Bartleby has no limit setting. `settings.set` needs no handler change, because FRI-2's contract no longer offers `run_limit_bartleby` and FRI-4 no longer maps it.
- D-39: the Bartleby Resume command now `exec`s `claude` with `FRIDAY_RESUME=<task handle>` (`RESUME_MARKER_ENV`), so the open session holds a marker for its whole life. `buildResumeCommand` gains a `handle` argument. Added the marker to the Bartleby test and a "Mac has no marker" test. Added an ask to FRI-17 to detect the marker and hold Bartleby runs ("Waiting for Bartleby", 24-hour escalation still applies).
- D-37: the 7-day folder retention behind the "removed 7 days after the task closed" text is now settled. No design change.
- Iteration 2: the Bartleby `buildResumeCommand` test row uses the valid handle `tk_abcdefghijklmnop`, and a "Bad handle" row (`tk_x` → `ApiRefusal('engine_error')`) was added.
