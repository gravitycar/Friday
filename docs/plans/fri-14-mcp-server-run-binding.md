# Implementation Plan: FRI-14 — MCP server with run binding

## Executive Summary
This plan builds `friday mcp`, the small program that lets Claude sessions talk to Friday. Mike's own Claude sessions use it to ask Friday for work, look up tasks, add notes and close tasks. Each agent run on the Mac gets its own copy, tied to that run's task by a secret pass that stops working when the run ends. Through it, an agent can report how its run ended, read GitLab, and ask the engine to post or retry on the task's merge request. The program itself makes no decisions. It passes every request to the engine, which applies all the rules: an agent's new task waits for Mike's approval, Mike's runs at once, and every answer names tasks by name, never by number.

## Spec Context
02 FR-21 and FR-22 define the stdio server and its tools. FR-23 says an agent's task waits and Mike's runs at once. FR-24 puts an ad-hoc task on the Mac unless Mike names Bartleby. FR-10 and FR-11 make `finish_task` the way a run ends and the way Mike's resumed session closes a task as `done`. 03 FR-9 binds each Mac run's server to its task, and the binding expires with the run. 02 FR-3 and AC-9 require names only.

Catalog item: FRI-14 — MCP server with run binding
Specification section: 02 FR-3, FR-10, FR-11, FR-21 to FR-24, AT-8, AT-9; 03 FR-9, FR-11
Acceptance criteria addressed: 02 AC-8 — Agent-created task waits; 02 AC-9 — Names only (MCP part)

Constraints observed:
- 01 DO-NOT-5 (catalog constraint): the MCP process holds no credential. It reaches GitLab only through the engine's `mcp.gitlabRead` (GET only, FRI-5's `reader()`) and `mcp.action` (FRI-6's gate). The binding token is a random run pass, not a GitLab or Shortcut credential, and it lives only in the run's `mcp.json` (in a folder `mac-reader` cannot read) and the engine's memory. It is never logged.
- 01 DO-NOT-1 to DO-NOT-3: the tool set is the five task tools, `gitlab_read` and seven FRI-6 GitLab actions. A test asserts the tool names. `gitlab_read` has no write path (`GitLabReader` has no `write`).
- 01 DO-NOT-4: no agent is started here.
- 01 DO-NOT-6: fixtures use the low-entropy placeholder binding `rb_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`. TS test fixtures carry `// gitleaks:allow`.
- 01 DO-NOT-8: the server adds tools to Mike's sessions and constrains nothing. Unbound calls get no guardrails. Registration is FRI-15's.
- 06 DO-NOT-1, DO-NOT-2: the server reads no job file. The action list comes from `jobDefinition`, and the mode from the gate.

## Dependencies
- Blocked by: FRI-6 (`ActionGate.request`, `GateContext`, `ActionOutcome`, `MalformedActionRequestError`), FRI-13 (`ApiServer`, `CallContext`, `createHandlers`, `ApiDeps`, `ApiRefusal`, `toApiError`, `toTaskRow`, `toRunSummary`, `toActionRecord`, `testApi()`).
- Uses: FRI-2 (schema, `METHOD_DEFS`, `MethodTypes`, `parseRequest`, `callEngine`, `EngineApiError`, `EngineUnreachableError`, `loadSchema`, fixtures loader), FRI-3 (`TaskStore` methods, `isClosed`, store errors, `LIMITS`), FRI-4 (`jobDefinition`), FRI-5 (`GitLabReader`, `InvalidApiPathError`, `GitLabError` family), FRI-10 (`RunBindings`, `RunBinding`, `McpLaunch`, `writeMcpConfig`), FRI-12 (`RunQueue.wake/stopTasks`, `EngineContext.bindings`, `EngineOptions.mcpLaunch`, `tasks.run_host`), FRI-1 (`createLogger`, `engineLogPath`, `tempRoot`).
- New dependency: `@modelcontextprotocol/sdk` ^1.26.0, the version MAPS uses.
- Blocks: FRI-15 (`friday mcp` calls `runMcpServer`), FRI-19 to FRI-22 (agents use the tools).
- POC and reference: the POC has no MCP server (codebase summary section 12). Its agent channel was `friday gl get` (`plugins/friday/src/cli.ts:307-312`) and `friday act …` (`cli.ts:363-465`), authorized by env vars the agent could change (`runner.ts:96-108`). Both are replaced: `gl get` by `gitlab_read`, and `act` by the action tools, with the run binding held outside the agent's reach. The MCP code follows MAPS's own server (`mike_agentic_programming_system/src/mcp/server.ts:8-13` imports, `:70` ListTools, `:315` CallTool, `:433` `isError`, `:481-484` stdio connect): the low-level `Server` with plain JSON Schema tool inputs and no zod.

## File Changes

### New Files
- `engine/src/mcp/tools.ts` — `MCP_TOOLS`, tool definitions and argument-to-request mapping.
- `engine/src/mcp/server.ts` — `createMcpServer`, `runMcpServer`.
- `engine/src/mcp/main.ts` — process entry for Mac runs.
- `engine/src/mcp/launch.ts` — `defaultMcpLaunch()`.
- `engine/src/mcp/names-only.ts` — `inspectMcpResult`, `NamesOnlyViolation`.
- `engine/src/api/mcp-handlers.ts` — `createMcpHandlers(deps)`, the engine-side rules.
- `engine/src/api/mcp-views.ts` — `toMcpTask`, `toMcpTaskDetail`.
- `contract/fixtures/mcp.*/…json` — listed under Contract.
- Tests: `engine/test/mcp-handlers.test.ts`, `mcp-binding.test.ts`, `mcp-server.test.ts`, `mcp-names-only.test.ts`, `mcp-stdio.test.ts`; `engine/test/support/mcp.ts`.

### Modified Files
- `contract/friday-api.schema.json` — `RequestEnvelope.binding`, eight `mcp.` methods and their definitions.
- `engine/src/api/generated/contract-types.ts` — regenerated (`npm run gen:api`).
- `engine/src/api/contract.ts` — eight `METHOD_DEFS` and `MethodTypes` entries.
- `engine/src/api/validate.ts` — `parseRequest` refuses `binding` on a non-`mcp.` method.
- `engine/src/api/handlers.ts` — `ApiDeps` gains `bindings`, `gate`, `gitlab`; `createHandlers` spreads `createMcpHandlers(deps)`.
- `engine/src/api/errors.ts` — maps `OpenTaskExistsError`, `FieldTooLongError`, `InvalidTaskInputError`, `MalformedActionRequestError`, `InvalidApiPathError`, `GitLabError`.
- `engine/src/store/tasks.ts`, `engine/test/store/tasks.test.ts` — `listMatching`.
- `engine/src/engine.ts` — passes the new `ApiDeps`; `EngineOptions.mcpLaunch` defaults to `defaultMcpLaunch()`.
- `engine/test/api-contract.test.ts` — the id-key walk skips GitLab-owned values (see Cross-plan notes).
- `engine/package.json`, lockfile — add the SDK.

## Implementation Details

### How a call flows
1. Claude starts `node <engine>/dist/src/mcp/main.js` (Mac run, `FRIDAY_RUN_BINDING` set by FRI-10's `mcp.json`) or `friday mcp` (Mike's session, no binding).
2. A `tools/call` maps to one engine method with `callEngine`, adding `binding` to the envelope when the process has one.
3. The engine resolves the caller from `CallContext.request.binding`, applies every rule, and returns a names-only result.
4. The MCP process runs `inspectMcpResult` on the result and returns it as JSON text.

### Contract additions (`contract/friday-api.schema.json`)
`RequestEnvelope` and each `mcp.` request variant gain `binding?: string`, pattern `^rb_[a-z2-7]{32}$` (FRI-10's token: `rb_` plus base32 of 20 bytes). `parseRequest` gets a step 4a: `binding` on a method not starting with `mcp.` → `bad_request`, field `/binding`.

```typescript
type McpTaskStatusFilter = TaskStatus | 'open' | 'needs me';
interface McpTask {                       // no handle, no id
  name: string; job: JobKey; ref: string; ref_url: string | null; status: TaskStatus;
  created_by: CreatedBy; awaiting_approval: boolean; updated_at: Timestamp;
  cost_usd: number; notes_first_line: string;
}
interface McpTaskLink { name: string; status: TaskStatus }
interface McpTaskDetail {
  task: McpTask; description: string; notes: string;
  parent: McpTaskLink | null; children: McpTaskLink[];
  runs: RunSummary[]; outward_actions: ActionRecord[];
}
interface McpSession { bound: boolean; task: string | null; job: JobKey | null; mode: JobMode | null; actions: OutwardAction[] }
interface McpCreateTaskParams { subject: string; ref: string; description?: string; prompt: string; host?: Host }   // subject 1..80, ref 1..300, description ≤4000, prompt minLength 1
interface McpListTasksParams { status?: McpTaskStatusFilter; search?: string; limit?: number }                    // search ≤200, limit 1..100
interface McpTaskName { task?: string }                                                                          // 1..200
interface McpAddNoteParams { task?: string; text: string }                                                       // text 1..32000
interface McpFinishTaskParams { task?: string; status: 'done-auto' | 'done' | 'needs feedback'; notes: string }  // notes 1..32000
interface McpFinishResult { task: McpTask; waiting_for_children: boolean }
interface McpGitLabReadParams { path: string; query?: Record<string, string | number | boolean>; all_pages?: boolean; max_pages?: number; as_text?: boolean }  // path 1..2000, max_pages 1..20
interface McpGitLabRead { data: unknown; truncated: boolean }
type McpGitLabAction = 'reply_to_thread' | 'resolve_thread' | 'award_emoji' | 'post_review_note' | 'post_mr_comment' | 'retry_job' | 'rebase_mr';
interface McpActionParams { action: McpGitLabAction; request: Record<string, unknown> }   // request: additionalProperties true; FRI-6 checks fields
interface McpActionOutcome { action: OutwardAction; result: ActionResult; target: string; reason: string | null; detail: Record<string, string | number | boolean> | null }
```

| Method | Params | Result |
|---|---|---|
| `mcp.session` | `EmptyParams` | `McpSession` |
| `mcp.createTask` | `McpCreateTaskParams` | `McpTask` |
| `mcp.listTasks` | `McpListTasksParams` | `{ tasks: McpTask[]; more: boolean }` (`McpTaskList`) |
| `mcp.getTask` | `McpTaskName` | `McpTaskDetail` |
| `mcp.addNote` | `McpAddNoteParams` | `McpTask` |
| `mcp.finishTask` | `McpFinishTaskParams` | `McpFinishResult` |
| `mcp.gitlabRead` | `McpGitLabReadParams` | `McpGitLabRead` |
| `mcp.action` | `McpActionParams` | `McpActionOutcome` |

That is eight methods. `METHOD_DEFS` and `MethodTypes` gain eight entries, and FRI-13's mapped `Handlers` type then requires eight handlers.

Fixtures (shared world from FRI-2; the bound task is `Pipelines ion!4657, failed unit tests`): `mcp.session/bound.json`, `mcp.session/unbound.json`, `mcp.createTask/mike.json` (`created_by: mike`, `awaiting_approval: false`), `mcp.createTask/agent.json` (with `binding`, `created_by: agent`, `awaiting_approval: true`), `mcp.createTask/open-exists.json` (`not_allowed`), `mcp.listTasks/needs-me.json`, `mcp.getTask/by-name.json`, `mcp.addNote/bound.json`, `mcp.finishTask/bound-done-auto.json` (result status `done-auto`), `mcp.finishTask/mike-done.json` (requested `done-auto`, result `done`), `mcp.finishTask/expired.json` (`not_allowed`), `mcp.gitlabRead/mr.json`, `mcp.action/would.json`, `mcp.action/refused.json`, `_envelope/binding-on-app-method.json` (`tasks.get` with `binding`, `bad_request` `/binding`).

### Engine side (`engine/src/api/mcp-handlers.ts`)

```typescript
export interface McpDeps {
  store: Store; bindings: RunBindings; gate: ActionGate; gitlab: GitLabReader;
  queue: Pick<RunQueue, 'wake' | 'stopTasks'>; log: Logger; checkout: () => string | null;
}
type Caller = { kind: 'mike' } | { kind: 'run'; token: string; binding: RunBinding; task: TaskRecord };
export function resolveCaller(d: McpDeps, call: CallContext): Caller;
export function createMcpHandlers(d: McpDeps): Pick<Handlers, McpMethodName>;
export const MAX_READ_BYTES = 1_048_576;
export const DEFAULT_LIST_LIMIT = 20;
```

`resolveCaller`:
- No `binding` → `mike`. Only Mike's user can open the `0600` socket (FRI-2), and `mac-reader` gives an agent no Bash line, interpreter or network tool that could open it (03 FR-5). So an agent reaches the engine only through its own bound server.
- `binding` set and `bindings.resolve(token)` undefined → `ApiRefusal('not_allowed', 'This Friday run has ended, so its Friday tools no longer work.')`. An unknown or expired binding is never treated as Mike.
- Otherwise `run`, with `task = store.tasks.get(binding.task)`.

Task lookup:
- `byName(name)`: `findByName(name)`. One open match → it. No open match → the newest match. More than one open match → `ApiRefusal('invalid_value', '<n> open tasks are named "<name>". …', 'task')`. None → `not_found`, "Friday has no task named \"<name>\"."
- `boundTarget(caller, name?)`: for a run, an absent `name` or one equal to the bound task's name (ASCII case ignored) gives the bound task. Any other name → `not_allowed`, "This run can only change its own task, <bound name>." For Mike, `name` is required (`invalid_value`, field `task`).
- `family(task)`: the task, its parent and its children. A run reads only its family. This is how 03 FR-9's "ties every tool call to the run's task" is read for reads.

Handlers:

| Method | Rule |
|---|---|
| `mcp.session` | Mike: `{ bound: false, task: null, job: null, mode: null, actions: [] }`. Run: the task name, job, `binding.runMode`, and `jobDefinition(job).outwardActions` filtered to `McpGitLabAction` |
| `mcp.createTask` | `host = params.host ?? 'mac'`. It must be a key of `jobDefinition('ad-hoc').hosts`, else `not_allowed`. `store.tasks.create({ job: 'ad-hoc', ref, subject, description, prompt, created_by: run ? 'agent' : 'mike', run_host: host })`. Mike → `queue.wake()` (02 FR-23: runs at once). Agent → no wake; it waits as `new`, unapproved, in "Friday Needs Me" (FRI-3 sets `approved`). Log `info` "task created" with name and `created_by` |
| `mcp.listTasks` | Mike: `store.tasks.listMatching({ statuses, search, limit: limit + 1 })`. Run: `family(task)` filtered the same way. `open` = `OPEN_STATUSES`; `needs me` = the `listNeedsMe` set. `more` is true when `limit + 1` came back; one is dropped |
| `mcp.getTask` | Mike: `byName`. Run: `byName` within `family`, else `not_allowed` "This run can only read its own task, its parent and its children." Absent name for a run → the bound task |
| `mcp.addNote` | `appendNote(boundTarget(...).handle, text)` |
| `mcp.finishTask` | below |
| `mcp.gitlabRead` | below |
| `mcp.action` | below |

`mcp.finishTask`:
1. `t = boundTarget(caller, params.task)`.
2. Run: `binding.reported` → `not_allowed` "This run already reported with finish_task." Status `done` → `invalid_value` field `status`, "A run finishes with done-auto or needs feedback."
3. `needs feedback` → `store.tasks.escalate(t.handle, notes)`, `waiting_for_children: false`.
4. Otherwise `final = run ? 'done-auto' : 'done'` (02 FR-11: Mike's finish gives `done`, whatever status he passes). `res = store.tasks.close(t.handle, final, { note: notes, whenChildrenOpen: 'wait' })` (FRI-3's ask). `waiting_for_children = res.waiting`.
5. Run: `bindings.markReported(token)`, only after the store call succeeded.
6. `queue.stopTasks(handles, 'cancelled')` for every closed task in `[res.task, ...res.changes]`, except the bound task. Closing it must not abort the run that is reporting. When Mike closes a task whose run is still going, that run is stopped (FRI-10 then leaves the closed task alone).

`mcp.gitlabRead`:
- Mike → `not_allowed`, "gitlab_read is for Friday's runs." (02 FR-22 lists agents only.)
- `reader = d.gitlab` (`client.reader()`, FRI-5's ask). The path is passed as is. FRI-5's `splitApiPath` refuses escapes (`InvalidApiPathError` → `invalid_value`, field `path`).
- `as_text` → `getText`. `all_pages` → `getAll(path, query, { maxPages: max_pages ?? 5 })`. Else `get`.
- Size: JSON whose serialized form passes `MAX_READ_BYTES` → `invalid_value` field `path`, "The answer is larger than 1 MiB. Ask for fewer items with per_page, page or fewer pages." Text over the cap returns the last `MAX_READ_BYTES` bytes, cut at a line start, with `truncated: true`. This is a deliberate partial result:
  - Job logs are the main text reads, and their failure is at the end.
  - Refusing would leave the agent no way to see a long log.
  - `truncated: true` tells the agent, so the cut is visible.
- A `GitLabError` → `ApiRefusal('not_found' for 404, otherwise 'engine_error', 'GitLab answered <status> for <path>: <message>')`. A `GitLabRateLimitedError` names the retry time.

`mcp.action`:
- Mike → `not_allowed`, "Outward actions are only for Friday's runs." Mike acts on GitLab himself.
- `raw = { ...params.request, action: params.action, ref: params.request.ref ?? caller.task.ref }`. A different `ref` is passed through, so the gate refuses and logs it (03 AC-5).
- `outcome = await gate.request(bindings.toGateContext(binding), raw)` (FRI-6's ask: `{ task, runId, origin: 'agent', runMode }`). Returned as is.
- `MalformedActionRequestError` → `invalid_value` with its field. `TaskNotFoundError` → `not_found`.
- The push actions are not offered. Mac runs cannot commit, and Bartleby pushes go through FRI-18's outbox.

### Views (`engine/src/api/mcp-views.ts`)

```typescript
export function toMcpTask(v: ViewDeps, t: TaskRecord): McpTask;            // from toTaskRow, keeping only McpTask's fields
export function toMcpTaskDetail(v: ViewDeps, t: TaskRecord): McpTaskDetail;
```

`toMcpTask` takes FRI-13's `toTaskRow` and copies an explicit field list, so `handle` and `actions` are never copied. `toMcpTaskDetail` uses `toRunSummary` and `toActionRecord` from FRI-13, and names only for parent and children.

### Store addition (`engine/src/store/tasks.ts`)

```typescript
listMatching(q: { statuses?: readonly TaskStatus[]; search?: string | null; limit: number }): TaskRecord[];
```

The SQL is `status IN (…)` when given, plus the same escaped `name LIKE` as `listHandled`, ordered `updated_at DESC, id DESC`, with `LIMIT`. `limit` must be 1 to 101, else `InvalidTaskInputError`.

### Errors (`engine/src/api/errors.ts` additions)

| Thrown | `code` | `field` |
|---|---|---|
| `OpenTaskExistsError` | `not_allowed`, "<open task name> is already open for that ref." | null |
| `FieldTooLongError` | `invalid_value`, its message | its field |
| `InvalidTaskInputError` | `invalid_value`, its message | null |
| `MalformedActionRequestError` | `invalid_value` | its `field` |
| `InvalidApiPathError` | `invalid_value` | `path` |

### MCP process (`engine/src/mcp/tools.ts`, `server.ts`)

```typescript
export interface McpToolDef {
  name: string; description: string; inputSchema: Record<string, unknown>;
  audience: 'all' | 'run';                     // 'run' tools are listed only when the process has a binding
  kind: 'task' | 'gitlab';                     // which names-only rule applies
  timeoutMs: number;                           // 10_000 for task tools, 120_000 for gitlab_read and actions
  toRequest(args: Record<string, unknown>): { method: McpMethodName; params: Record<string, unknown> };
}
export const TASK_TOOLS: readonly McpToolDef[];     // create_task, list_tasks, get_task, add_note, finish_task
export const RUN_TOOLS: readonly McpToolDef[];      // gitlab_read and the seven actions
export const MCP_TOOLS: readonly McpToolDef[];

export interface McpServerOptions {
  binding?: string;                            // from FRIDAY_RUN_BINDING
  socketPath?: string; log?: Logger;
  call?: typeof callEngine;                    // tests
}
export function createMcpServer(opts: McpServerOptions): Server;
export async function runMcpServer(opts?: McpServerOptions): Promise<void>;
```

- Task tools map 1:1: `create_task` → `mcp.createTask` (args `subject`, `ref`, `description`, `prompt`, `host`), and so on. Each `inputSchema` has `additionalProperties: false`, and its properties equal the matching contract params definition (a test checks this).
- Each action tool's `inputSchema` lists FRI-6's fields for that action plus an optional `ref`. `toRequest` gives `{ method: 'mcp.action', params: { action: name, request: args } }`.
- Descriptions are written for the agent. For example, `finish_task`: "Call exactly once at the end of a run. status done-auto when everything is settled, or needs feedback with every open question in notes." The action tools say that in dry-run the result is `would` and nothing is posted.
- `ListTools`: unbound → `TASK_TOOLS`. Bound → `TASK_TOOLS`, `gitlab_read`, and the action tools whose names are in `mcp.session`'s `actions`. If that call fails, all seven are listed and the engine still refuses.
- `CallTool`: unknown tool, or a `run` tool on an unbound process → `isError` "Unknown tool". Otherwise `call(method, params, { socketPath, timeoutMs, binding })`, then `inspectMcpResult(def.kind, result)`, then `{ content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }`.
- Errors become `isError: true` text: `EngineApiError` → its message (plus " (field: x)" when set); `EngineUnreachableError` → "Friday's engine is not running."; `NamesOnlyViolation` → "Friday withheld a result that contained an internal task id." and an `error` log.
- `callEngine` (FRI-2) gains `binding?: string` in `EngineClientOptions`, which is put on each request envelope.
- Logging goes to `createLogger({ name: 'mcp', file: <logs folder>/mcp.log })`. stdout carries only the MCP protocol. The binding is never logged.
- `runMcpServer` connects a `StdioServerTransport` and resolves when stdin closes.

`engine/src/mcp/main.ts`: `await runMcpServer({ binding: process.env.FRIDAY_RUN_BINDING || undefined })`. A set but malformed value (not `^rb_[a-z2-7]{32}$`) exits 1 with a stderr line, so FRI-10's init check sees the server failed. It is never run unbound. This is the process entry for Mac runs only. The engine entry stays FRI-11's `main.ts`, and `friday mcp` is FRI-15's.

`engine/src/mcp/launch.ts`:

```typescript
export function defaultMcpLaunch(): McpLaunch;   // { command: process.execPath, args: [fileURLToPath(new URL('./main.js', import.meta.url))] }
```

Both paths are absolute (FRI-10 requires it). A missing `main.js` throws `McpLaunchMissingError` naming the path.

### Names-only inspection (`engine/src/mcp/names-only.ts`)

```typescript
export class NamesOnlyViolation extends Error { constructor(readonly path: string) }
export const TASK_HANDLE_RE = /tk_[a-z2-7]{16}/;
export function inspectMcpResult(kind: 'task' | 'gitlab', value: unknown): void;
```

- Every kind: any string containing a task handle → violation.
- `task`: any object key `id`, `handle`, or ending in `_id` or `_handle` → violation.
- `gitlab`: keys are not checked under `data` (`gitlab_read`) or `detail` (actions), because they hold GitLab's own ids (`note_id`, a job `id`), which are not task ids. The rest of the result is checked as `task`.

The engine builds results from explicit field lists, so the inspection is a second layer. It runs on every result before it leaves the process.

### Composition (`engine/src/engine.ts`)
- FRI-13's `createHandlers` call gains `bindings: ctx.bindings` (FRI-12), `gate` (FRI-11 step 7) and `gitlab: gitlab.reader()`.
- `EngineOptions.mcpLaunch` default becomes `defaultMcpLaunch()` (FRI-12's ask). `null` still disables Mac runs for tests.

## Error Handling
- An expired or unknown binding → `not_allowed`, the fixed "run has ended" text. Never a fallback to Mike.
- `binding` on an app method → `bad_request` `/binding`.
- A bound write to another task → `not_allowed`, naming the bound task.
- A second `finish_task` in one run → `not_allowed`.
- An ambiguous or unknown name → `invalid_value` or `not_found`, naming the name.
- A refused outward action → a normal result with `result: 'refused'` and the reason, already logged by the gate.
- An engine that is not running → tool error "Friday's engine is not running."
- A result that fails the names-only inspection → withheld, tool error, `error` log.
- Silent partial result: only an over-long `gitlab_read` text, justified above and flagged with `truncated`.

## Unit Test Specifications
`node:test`, `node:assert/strict`, `tempRoot()`, no IDs in test names. `test/support/mcp.ts` exports `testMcp(opts?)`. It extends FRI-13's `testApi()` with a real `RunBindings`, FRI-6's `testGate()` pieces on FRI-5's `FakeGitLab`, and a helper `boundRun(task)` that starts a run with `store.runs.start` and `bindings.issue`, returning `{ token, runId }`. `client(binding?)` returns an SDK `Client` connected to `createMcpServer` over `InMemoryTransport.createLinkedPair()`. Placeholder tokens carry `// gitleaks:allow`.

### Engine rules (`mcp-handlers.test.ts`)
| Case | Expected |
|---|---|
| Mike creates | `created_by: mike`, `awaiting_approval: false`, status `new`; the `FakeLauncher` receives it after the wake |
| Agent creates | `created_by: agent`, `awaiting_approval: true`; in `tasks.needsMe`; the launcher receives nothing |
| Agent task runs after approval | `tasks.approve` through the API → the launcher receives it |
| Bartleby host | `host: 'bartleby'` → `run_host` is `bartleby` |
| Open task exists | a second ad-hoc task on the same ref → `not_allowed` naming the open task |
| List filters | `status: 'needs me'`, `search: 'ion'`, `limit: 1` → one task, `more: true` |
| Get by name | the exact name in other case → the detail; parent and children by name |
| Ambiguous name | two open children with one name → `invalid_value` |
| Mike finishes | `status: 'done-auto'` on an escalated task → `done` |
| Mike finishes a running task | the task has an active run → `stopTasks` called with its handle and `'cancelled'` |
| Run finishes | bound `done-auto` → `done-auto`; `binding.reported` true; the run is not stopped |
| Run escalates | bound `needs feedback` → status `needs feedback`, notes appended |
| Parent waits | bound `done-auto` with an open child → `waiting_for_children: true`, status `in progress` |
| Second finish | → `not_allowed`, status unchanged |
| Run says done | bound `status: 'done'` → `invalid_value`, field `status` |
| Run writes elsewhere | bound `add_note` naming another task → `not_allowed` naming the bound task |
| Run reads outside its family | bound `get_task` on an unrelated task → `not_allowed` |
| Mike cannot read GitLab or act | unbound `gitlab_read` and `post_mr_comment` → `not_allowed` |
| GitLab read | `projects/metarouter%2Fion/merge_requests/4657` → the fake's JSON |
| Path escape | `../../oauth/token` → `invalid_value`, field `path` |
| Long log | a 3 MiB trace → the last 1 MiB from a line start, `truncated: true` |
| Big JSON | 2 MiB of JSON → `invalid_value` |
| Action through the gate | bound `post_mr_comment` with no `ref` → the gate saw the task's ref, `origin: 'agent'`, the run id and run mode; result `done`; the fake's write body starts with the generated-note line |
| Other MR | bound `retry_job` with ref `metarouter/ion!4658` → `refused`, one refused row, no write |
| Dry-run run | binding `runMode: 'dry-run'` → `would`, no write |
| Session | bound pipelines run → `actions: ['retry_job']`, mode, and task name |

### Binding (`mcp-binding.test.ts`)
| Case | Expected |
|---|---|
| Expires with the run | issue, then `revoke` → `add_note` gives the "run has ended" error; notes unchanged |
| No fallback | an expired binding calling `create_task` → error; no task created |
| Unknown token | a well-formed token never issued → the same error |
| Restart | a new `RunBindings` (engine restart) → the old token fails |
| App method refuses binding | `tasks.get` with `binding` → `bad_request`, `/binding` |
| Launcher integration | FRI-10's launcher with a holding `fakeClaude`; the test reads the token from the dumped `mcp.json` and calls `mcp.finishTask` through the API before releasing it → outcome `reported`. Without the call → `no_report` |

### MCP process (`mcp-server.test.ts`)
| Case | Expected |
|---|---|
| Unbound tools | names exactly `create_task`, `list_tasks`, `get_task`, `add_note`, `finish_task` |
| Bound tools | a pipelines run → the five, `gitlab_read`, `retry_job` |
| Tool names allowed | every tool name in `MCP_TOOLS` is a task tool, `gitlab_read`, or an FRI-6 GitLab action; none contains `merge`, `approve` or `close` |
| Schemas match | each task tool's `inputSchema` properties equal its contract params definition's properties |
| Extra argument | `finish_task` with `force: true` → `isError`, the message names `/force` |
| Engine down | no socket → `isError` "Friday's engine is not running." |
| Run tool unbound | calling `gitlab_read` on an unbound server → `isError` "Unknown tool" |

### Names only (`mcp-names-only.test.ts`)
- `inspectMcpResult`: `{ id: 3 }`, `{ parent_handle: 'x' }` and a string with a `tk_` handle fail for `task`; `{ data: { id: 9, note_id: 4 } }` passes for `gitlab`; a `tk_` handle inside `data` fails.
- Key scenario below.

### Stdio (`mcp-stdio.test.ts`)
Spawn `defaultMcpLaunch()` with `FRIDAY_ROOT` set and a bound token, against `testMcp()`'s socket, through the SDK's `StdioClientTransport`. `list_tasks` returns the bound task's family. A malformed `FRIDAY_RUN_BINDING` → the process exits 1.

### Key scenario: an agent's task waits, Mike's runs at once
Setup: `testMcp()`, a pipelines task with a bound run, the engine running.
Action: through the bound client, `create_task({ subject: 'audit export', ref: 'sc-47293', prompt: 'Check the export.' })`. Then, through an unbound client, `create_task({ subject: 'tidy notes', ref: 'sc-47294', prompt: 'Tidy.' })`. Pump the queue.
Expected: the first is `new`, `awaiting_approval: true`, in `tasks.needsMe`, and never handed to the launcher. The second reaches the launcher on the next pump. After `tasks.approve` on the first, it reaches the launcher too.

### Key scenario: no MCP result carries a task's numeric id
Setup: create 40 filler tasks so the internal ids of the tasks under test are 41 and up. Make a parent with two children, runs and action rows.
Action: call every tool, bound and unbound, and collect every result text.
Expected: no result has a key `id`, `handle`, `*_id` or `*_handle` outside `data` and `detail`, and no `tk_` string. No JSON number in a task tool's result equals an internal task id, read from SQLite by the test.

## Notes
- Commit and MR title: `feat(engine): add the Friday MCP server with run binding`.
- Build check: from `engine/`, `npm install`, `npm run gen:api`, `npm run check`.
- No MCP server exists in the Friday repo or the POC. The SDK usage follows MAPS's server.
- Each tool call opens one socket connection (`callEngine`). Calls are few, and this avoids reconnect logic.
- Claude starts the server with the run's scrubbed environment plus the `mcp.json` `env`. `HOME` gives the socket path, and `FRIDAY_ROOT` reaches tests.

## Cross-plan notes
- FRI-2 (followed): methods under `mcp.`, an optional `binding` on the envelope, fixtures under `contract/fixtures/mcp.*`, and the client is `callEngine`. Extended: `EngineClientOptions.binding`; `parseRequest` refuses `binding` on app methods. BACKWARD: the fixture test "Handles only" walks for `id` and `_id` keys; it must skip values under `mcp.gitlabRead`'s `result.data` and `mcp.action`'s `result.detail`, which hold GitLab ids.
- FRI-3 (followed): `finish_task` uses `close(…, { whenChildrenOpen: 'wait' })`; `OpenTaskExistsError` is reported with the open task's name; Mike's finish gives `done`. Extended: `listMatching`.
- FRI-5 (followed): `gitlab_read` uses `client.reader()` with the agent's path as is.
- FRI-6 (followed): the gate gets the run binding as `GateContext` via `toGateContext`; outcomes are returned as is; `MalformedActionRequestError` and `TaskNotFoundError` become tool errors.
- FRI-7 (followed): the server key stays `friday` (FRI-10 writes it); `mac-reader` allows `mcp__friday`.
- FRI-10 (followed): `RunBindings.resolve`, `toGateContext`, `markReported` after a successful `finish_task`, and `McpLaunch` with an absolute command from `defaultMcpLaunch()`.
- FRI-12 (followed): `create_task` takes `host` (default `mac`), refuses a host the `ad-hoc` entry lacks, stores `run_host`; `wake()` after Mike creates; `defaultMcpLaunch()` is the default `mcpLaunch`.
- FRI-13 (followed): `mcp.` handlers join `createHandlers`; the binding is read from `CallContext.request`; `toTaskRow` is reused so affordance and name rules stay in one place. Extended: `ApiDeps` gains `bindings`, `gate`, `gitlab`; `toApiError` gains five mappings.
- Interpretation for Mike: a bound run may read only its own task, its parent and its children, and may write only its own task. `create_task` is the one call that makes a new task, and that task waits for approval.
- Interpretation: the push actions are not MCP tools. Mac runs cannot commit, and Bartleby pushes use the outbox (FRI-18).
- Ask: to FRI-15: `friday mcp` calls `runMcpServer()` with no binding (and refuses to start if `FRIDAY_RUN_BINDING` is set); register it at user scope as `friday`.
- Ask: to FRI-23: skip `contract/fixtures/mcp.*` in the Swift fixture tests, and ignore the `mcp.` method names; the app never calls them.
- Ask: to FRI-19 to FRI-22: prompts end runs with `finish_task` and request actions by the tool names in `MCP_TOOLS`; `ref` may be left out.

## Code Comment Guidelines
Avoid comments in code. Details around why code was written or what it does belong in the git commit, not in the source files. Comments which are absolutely vital (security warnings, "do not edit" notes, a `gitleaks:allow` suppression marker on a fixture value) may be included in the source files. So-called 'step comments', i.e. '// initialize connection', '// provide user name', etc. should never be placed in source files. Never reference a spec, plan, or decision-record ID in a code comment, such as '// per AC-3' or '// see D-10'. The ID means nothing to a reader without that document open, and that context belongs in the plan or the git commit, not the source file. This rule applies equally to test names and descriptions (`it('...')`, `describe('...')`). Name the behavior under test, never the criterion or plan ID.
