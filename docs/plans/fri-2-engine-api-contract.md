# Implementation Plan: FRI-2 — Engine API contract

## Executive Summary
This plan writes down, in one place, exactly what the Friday app, the `friday` command and the MCP server can ask the engine and what the engine answers: the task lists, a task's detail, the item buttons (Done, Dismiss, Approve, Resume), the engine's state and controls, and the job and engine settings. The definition is a JSON Schema file that any language can read, plus a folder of example request and answer files. The engine's tests and the Swift app's tests both check themselves against those same examples, so the two sides cannot drift apart. It also adds a small TypeScript client that the `friday` command and the MCP server will use to talk to the engine.

## Spec Context
01 Architecture says the app holds no business rules and sends every action through the engine, and 04 Executive Summary repeats it. This contract is that boundary. FRI-13 serves it and FRI-23 consumes it. The contract makes the engine compute every decision the app would otherwise make: which buttons a row has, which engine controls are offered, which job fields are editable, list order, the default date range and search matching.

Catalog item: FRI-2 — Engine API contract
Specification section: 01 Architecture; 02 FR-2, FR-3, FR-5, FR-6, FR-15, FR-17, FR-18, FR-23, Data Requirements; 03 FR-11, FR-14, FR-19; 04 FR-1 to FR-16; 06 FR-2, FR-6, FR-10 to FR-15
Acceptance criteria addressed: none owned. It provides the shared shape for 04 AC-1, 04 AC-3 and 02 AC-9, and its fixture test enforces the names-only rule at the contract level (no numeric task id in any field).

Constraints observed:
- 04 DO-NOT-2 (no task rules in the app): every result carries engine-computed affordances (`TaskRow.actions`, `awaiting_approval`, `EngineStatus.controls`, `JobView.editable_fields`, `next_runs`). Lists come in display order. `tasks.handled` defaults its range on the engine side. The schema says the app must not reorder, filter or derive these.
- 01 DO-NOT-1, DO-NOT-2, DO-NOT-3: the contract has no method that touches an MR. `tasks.approve` approves a Friday task (02 FR-23), not a GitLab MR. The fixtures avoid every pattern from FRI-1's repo scan.
- 01 DO-NOT-6: no method accepts or returns a token. Token setup stays in the `friday` command (FRI-5, FRI-15). Fixtures hold only placeholder data.
- 06 DO-NOT-1: `jobs.setField` accepts only the six 06 FR-12 fields. There is no profile, action or command-line field.
- 06 DO-NOT-2: `JobView` is defined as read from `job.md` on every call. The contract has no store-backed job settings.
- 01 DO-NOT-4, DO-NOT-5, DO-NOT-7, DO-NOT-8, 04 DO-NOT-1: not touched. The contract starts no agent, adds no surface and installs nothing.

## Dependencies
- **Blocked by**: FRI-1. Uses `engine/` layout, `paths.ts` (`appSupportDir`, `ensureDir`, `fridayRoot`), `tempRoot()`, the lint rules and the repo scan.
- **Blocks**: FRI-13 (server), FRI-23 (Swift client). FRI-14 and FRI-15 use `EngineClient`.
- **Uses**: `ajv` ^8 (new runtime dependency), `json-schema-to-typescript` ^15 (new dev dependency), `node:net`, `node:crypto`.
- **POC reference**: the POC has no IPC (codebase summary section 12, gap 4). Its Resume command shape (`src/inbox.ts:165-177`, `cd <cwd> && claude --resume <id>`, wrapped in `ssh -t <host> 'sudo -u <user> -H bash -lc ...'` for Bartleby) is the model for the `ResumeCommand.command` fixtures. Nothing else is ported.

## File Changes

### New Files
- `contract/friday-api.schema.json` — the language-neutral contract (JSON Schema draft-07).
- `contract/fixtures/<method>/<case>.json` — example exchanges, one folder per method, plus `contract/fixtures/_envelope/` (list below).
- `engine/src/api/generated/contract-types.ts` — TypeScript types generated from the schema and committed.
- `engine/src/api/contract.ts` — `API_VERSION`, `METHOD_DEFS`, `ParamsOf`/`ResultOf`, re-exported types.
- `engine/src/api/schema.ts` — locates and loads the schema file.
- `engine/src/api/validate.ts` — ajv validators for requests, results and responses.
- `engine/src/api/framing.ts` — newline-delimited JSON framing.
- `engine/src/api/client.ts` — `EngineClient` and `callEngine`.
- `engine/scripts/api-codegen.ts`, `engine/scripts/gen-api-types.ts` — type generation.
- `engine/test/support/contract-fixtures.ts` — fixture loader.
- `engine/test/support/fixture-server.ts` — fake engine that replays fixtures (for FRI-14, FRI-15 and this plan's client tests).
- `engine/test/api-contract.test.ts`, `engine/test/api-framing.test.ts`, `engine/test/api-validate.test.ts`, `engine/test/api-client.test.ts`.

### Modified Files
- `engine/src/paths.ts` — add `apiSocketPath()` and `SocketPathTooLongError`.
- `engine/test/paths.test.ts` — socket path cases.
- `engine/package.json` — add `ajv` to `dependencies`, `json-schema-to-typescript` to `devDependencies`, add the `gen:api` script; update the lockfile.
- `engine/tsconfig.json` — `include` adds `"scripts/**/*"`.
- `engine/eslint.config.js` — `ignores` adds `'src/api/generated/**'`.
- `engine/.prettierignore` — add `src/api/generated/`.

## Implementation Details

### Transport

- **Socket**: a Unix domain socket at `apiSocketPath()` = `appSupportDir()/engine.sock`, which is `~/Library/Application Support/Friday/engine.sock` by default. FRI-13 creates it mode `0600` in a `0700` folder, so only Mike's user can connect. 03 FR-5 already denies `mac-reader` reads of that folder. A Unix socket, not localhost TCP, because no other local process or network peer can reach it, and Bartleby has no route to it.
- **Framing**: UTF-8 newline-delimited JSON. A message is one JSON object followed by `\n`. A message is at most `MAX_MESSAGE_BYTES` = 4 MiB, which leaves room for FRI-14's 1 MB prompts. A connection carries any number of requests. The server answers each with exactly one response, in request order. Clients send one request at a time. The app may keep its connection open, and the command connects once per call.
- **Versioning**: every message carries `"v": 1`. The engine answers another value with `unsupported_version`. The app and the engine ship from one repo, so there is no compatibility window.
- **Unreachable** is not a schema state. A client that cannot connect (`ENOENT`, `ECONNREFUSED`) or gets no answer within its timeout reports "not reachable" (04 FR-10, FR-18). Start Engine is a `launchctl` call (FRI-15, FRI-25), not an API method.

### Schema conventions (`contract/friday-api.schema.json`)

- Draft-07, every type under `definitions` with `title` equal to its key (this names the generated TS types). The root is `{ "title": "ApiMessage", "oneOf": [ApiRequest, ApiResponse] }`.
- Every object has `"additionalProperties": false`. Every listed field is `required`. A field shown as `T | null` below is required and nullable (`"type": [..., "null"]`). A field shown with `?` may be absent (request params only).
- Keys are `snake_case`. Enum values are the spec's own words (`"needs feedback"`, `"done-auto"`).
- `Timestamp`: string, pattern `^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$`, which is exactly `Date.prototype.toISOString()` output. UTC with milliseconds.
- `TaskHandle`: string, pattern `^tk_[a-z2-7]{16}$`. This is an opaque handle, never the numeric `id`, and the app never shows it. No property in the schema is named `id` or ends in `_id` (02 FR-3, AC-9). The request correlation field is `rid`.
- Money: `cost_usd` is a JSON number `>= 0`.
- The root `description` states these conventions in prose for the Swift side. The `TaskRow.actions` and `items` descriptions state "computed by the engine; display as given".

### Types

The shapes below are the schema definitions, written as TS for brevity. The builder writes each one as a JSON Schema definition under the conventions above.

```typescript
type JobKey = 'reviews' | 'mr-comments' | 'pipelines' | 'rebases' | 'ad-hoc';
type TaskStatus = 'new' | 'in progress' | 'needs feedback' | 'done-auto' | 'done' | 'cancelled';
type CreatedBy = 'job' | 'mike' | 'agent';
type Host = 'mac' | 'bartleby';
type ItemAction = 'done' | 'dismiss' | 'approve' | 'open' | 'resume';
type OutwardAction = 'reply_to_thread' | 'resolve_thread' | 'award_emoji' | 'post_review_note' | 'post_mr_comment'
  | 'retry_job' | 'rebase_mr' | 'push_branch' | 'force_push_branch';
type ActionResult = 'done' | 'would' | 'refused';
type JobMode = 'dry-run' | 'live';
type JobField = 'enabled' | 'mode' | 'schedule' | 'timezone' | 'model' | 'budget_usd';
type EngineState = 'running' | 'paused' | 'stopped' | 'paused_usage';
type EngineControl = 'pause' | 'resume' | 'stop';
type ErrorCode = 'bad_request' | 'unsupported_version' | 'unknown_method' | 'not_found' | 'not_allowed'
  | 'invalid_value' | 'engine_error';

interface TaskRow {                       // 04 FR-4
  handle: TaskHandle; name: string; job: JobKey; job_name: string;
  ref: string; ref_url: string | null;    // pattern ^(https|file)://
  status: TaskStatus; created_by: CreatedBy;
  awaiting_approval: boolean;             // 02 FR-23: agent-created, not yet approved
  updated_at: Timestamp; notes_first_line: string;
  actions: ItemAction[];                  // uniqueItems
}
interface TaskLink { handle: TaskHandle; name: string; status: TaskStatus }
interface RunSummary {                    // 02 FR-6, 06 FR-8
  host: Host; started_at: Timestamp; ended_at: Timestamp | null;
  cost_usd: number | null; outcome: string | null;
  job_commit: string | null; job_folder_dirty: boolean | null;
}
interface ActionRecord {                  // 03 FR-14
  at: Timestamp; action: OutwardAction; target: string; result: ActionResult;
  reason: string | null; run_started_at: Timestamp | null;
}
interface TaskDetail {                    // 04 FR-5
  task: TaskRow; description: string; notes: string; cost_usd: number;
  created_at: Timestamp; closed_at: Timestamp | null;
  parent: TaskLink | null; children: TaskLink[];
  runs: RunSummary[]; outward_actions: ActionRecord[];   // oldest first
}
interface ResumeCommand { host: Host; command: string }   // one shell line for Terminal's "do script"
interface EngineStatus {                  // 04 FR-10 to FR-12, 02 FR-15, FR-17
  api_version: 1; engine_version: string; state: EngineState;
  usage_paused_until: Timestamp | null;   // set only in paused_usage
  controls: EngineControl[]; needs_me_count: number;   // integer >= 0
  running: { mac: number; bartleby: number };          // integers >= 0
}
interface JobFields {                     // 06 FR-2, FR-12
  enabled: boolean | null; mode: JobMode; schedule: string | null; timezone: string | null;
  model: string; budget_usd: number;      // exclusiveMinimum 0
}
interface JobProblem {                    // 06 FR-10, FR-11
  file: string; field: string | null; line: number | null; message: string; using_last_good: boolean;
}
interface JobView {
  key: JobKey; name: string; job_file: string; folder: string;   // absolute paths, for Edit Prompt… and Show Job Folder
  settings: JobFields; editable_fields: JobField[];
  next_runs: Timestamp[];                 // maxItems 3, empty when disabled or unscheduled
  problem: JobProblem | null;
}
interface RepoView { project: string; default_branch: string; test_only: boolean }
interface EngineSettings {                // 04 FR-16, 02 FR-18, 06 FR-6
  run_limits: { mac: number };                     // integer 1..16; Bartleby runs one task at a time and has no limit setting (D-38)
  checkout_path: string; repos: RepoView[];         // repos read-only
}
type JobFieldChange =                     // oneOf; each variant { job, field, value }
  | { job: JobKey; field: 'enabled'; value: boolean }
  | { job: JobKey; field: 'mode'; value: JobMode }
  | { job: JobKey; field: 'schedule'; value: string }
  | { job: JobKey; field: 'timezone'; value: string }
  | { job: JobKey; field: 'model'; value: string }
  | { job: JobKey; field: 'budget_usd'; value: number };
type EngineSettingChange =
  | { field: 'run_limit_mac'; value: number }       // integer 1..16
  | { field: 'checkout_path'; value: string };      // minLength 1
interface ApiError { code: ErrorCode; message: string; field: string | null }
```

Envelope definitions:

```typescript
interface RequestEnvelope { v: 1; rid: string; method: string; params: object }   // rid 1..64 chars
type ApiRequest = /* oneOf, one variant per method: */ { v: 1; rid: string; method: 'tasks.get'; params: TaskRef } | ...;
type ApiResponse =
  | { v: 1; rid: string; ok: true; result: object }          // result checked per method by validate.ts
  | { v: 1; rid: string | null; ok: false; error: ApiError }; // rid null when the line could not be parsed
```

### Methods

| Method | Params definition | Result definition | Engine rule the contract fixes |
|---|---|---|---|
| `engine.status` | `EmptyParams` `{}` | `EngineStatus` | `controls` reflects state |
| `engine.pause` | `EmptyParams` | `EngineStatus` | persisted (02 FR-15) |
| `engine.resume` | `EmptyParams` | `EngineStatus` | |
| `engine.stop` | `EmptyParams` | `EngineStatus` | ends running agents |
| `tasks.needsMe` | `EmptyParams` | `TaskList` `{ items: TaskRow[] }` | 04 FR-2 set, newest first |
| `tasks.handled` | `HandledQuery` `{ from?, to?, search? }` (search maxLength 200) | `HandledList` `{ from, to, search: string \| null, items }` | `done-auto` only; default range is the last 7 days; case-insensitive name substring; newest first |
| `tasks.get` | `TaskRef` `{ task: TaskHandle }` | `TaskDetail` | |
| `tasks.done` | `TaskRef` | `TaskRow` | closes as `done` |
| `tasks.dismiss` | `TaskRef` | `TaskRow` | closes as `cancelled` (cascades, 02 FR-8) |
| `tasks.approve` | `TaskRef` | `TaskRow` | only when `awaiting_approval` |
| `tasks.resumeCommand` | `TaskRef` | `ResumeCommand` | built from the last run (02 FR-6, 03 FR-19) |
| `jobs.list` | `EmptyParams` | `JobList` `{ jobs: JobView[] }` | registry order |
| `jobs.checkField` | `JobFieldChange` | `NextRuns` `{ next_runs: Timestamp[] }` | validates without writing |
| `jobs.setField` | `JobFieldChange` | `JobView` | validates, then writes one field (06 FR-13, FR-14) |
| `settings.get` | `EmptyParams` | `EngineSettings` | |
| `settings.set` | `EngineSettingChange` | `EngineSettings` | |

The `MethodName` definition is the enum of these 16 names. The rules column is FRI-13's to build. FRI-2 records them in each definition's `description` and shows them in fixtures. Error codes by situation: unknown handle → `not_found`; action not in the row's `actions` → `not_allowed`; a task with no run → `not_allowed`; a bad job or setting value → `invalid_value` with `field`; a params schema failure → `bad_request` with `field` set to the JSON pointer of the first failing path; an unexpected engine exception → `engine_error`. `message` is plain English for Mike and never contains a numeric task id.

### `engine/src/api/contract.ts`

```typescript
export * from './generated/contract-types.js';
export const API_VERSION = 1 as const;
export const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;

export const METHOD_DEFS = {
  'engine.status': { params: 'EmptyParams', result: 'EngineStatus' },
  'tasks.handled': { params: 'HandledQuery', result: 'HandledList' },
  // ...one entry per method, as in the table
} as const satisfies Record<MethodName, { params: string; result: string }>;

export interface MethodTypes {
  'engine.status': { params: EmptyParams; result: EngineStatus };
  // ...one entry per method
}
export type ParamsOf<M extends MethodName> = MethodTypes[M]['params'];
export type ResultOf<M extends MethodName> = MethodTypes[M]['result'];
export const METHODS = Object.keys(METHOD_DEFS) as MethodName[];
```

`satisfies Record<MethodName, ...>` makes a missing or extra method a compile error. `MethodName` comes from the generated file.

### `engine/src/api/schema.ts`

```typescript
export function contractDir(): string;   // fileURLToPath(new URL('../../../../contract/', import.meta.url))
export function schemaPath(): string;    // contractDir()/friday-api.schema.json
export function loadSchema(): Record<string, unknown>;   // cached after first read
export class ContractMissingError extends Error {}
```

Compiled `engine/dist/src/api/schema.js` sits four levels below the repo root, so the engine always reads the schema from the checkout it runs from. A missing or unparsable file throws `ContractMissingError` naming the path (FRI-15 must run the engine from the repo checkout, see Cross-plan notes).

### `engine/src/api/validate.ts`

```typescript
export class ContractViolation extends Error {
  constructor(readonly code: 'bad_request' | 'unsupported_version' | 'unknown_method',
              readonly rid: string | null, readonly field: string | null, message: string);
}
export function parseRequest(line: string): ApiRequest;            // throws ContractViolation
export function checkResult<M extends MethodName>(method: M, result: unknown): ResultOf<M>;  // throws ContractViolation('bad_request')
export function parseResponse(line: string, method: MethodName): ApiResponse;   // checks envelope, then result per method
export function violationResponse(v: ContractViolation): ApiResponse;
```

One `Ajv` instance (`new Ajv({ strict: true, allErrors: false })`) with the schema added under `friday-api`. Per-definition validators come from `ajv.getSchema('friday-api#/definitions/<Name>')` and are compiled once.

`parseRequest` checks in order, so each failure gets the right code:
1. `JSON.parse` fails or the value is not an object → `bad_request`, `rid: null`.
2. `v !== 1` → `unsupported_version`, keeping `rid` when it is a string.
3. The `RequestEnvelope` schema fails → `bad_request`.
4. `method` not in `METHODS` → `unknown_method`.
5. `params` fails `definitions[METHOD_DEFS[method].params]` → `bad_request`, `field` = the first error's `instancePath` (or `/` + `missingProperty`).

FRI-13 calls `parseRequest` on every line. In tests it also calls `checkResult` on every result it sends, so the server cannot answer outside the contract.

### `engine/src/api/framing.ts`

```typescript
export function encodeMessage(msg: object): string;   // JSON.stringify(msg) + '\n'; throws MessageTooLargeError over MAX_MESSAGE_BYTES
export class LineDecoder {
  constructor(maxBytes?: number);
  push(chunk: Buffer): string[];   // complete lines, without '\n'; a split UTF-8 character is held until complete
  end(): void;                     // throws TruncatedMessageError when bytes remain without '\n'
}
export class MessageTooLargeError extends Error {}
export class TruncatedMessageError extends Error {}
```

`push` throws `MessageTooLargeError` as soon as the buffered bytes without a newline exceed `maxBytes`. The owner then closes the connection. Nothing is silently cut.

### `engine/src/api/client.ts`

```typescript
export interface EngineClientOptions { socketPath?: string; timeoutMs?: number }   // defaults apiSocketPath(), 10_000
export class EngineClient {
  constructor(opts?: EngineClientOptions);
  call<M extends MethodName>(method: M, params: ParamsOf<M>): Promise<ResultOf<M>>;
  close(): Promise<void>;
}
export function callEngine<M extends MethodName>(method: M, params: ParamsOf<M>, opts?: EngineClientOptions): Promise<ResultOf<M>>;
export class EngineUnreachableError extends Error { constructor(readonly socketPath: string, readonly cause: unknown) }
export class EngineApiError extends Error { constructor(readonly error: ApiError) }   // message = error.message
export class EngineProtocolError extends Error {}
```

- The client connects lazily on the first `call` with `net.createConnection({ path })`. `ENOENT`, `ECONNREFUSED`, `EACCES` or no connection within `timeoutMs` → `EngineUnreachableError`.
- Each call uses `rid = randomUUID()`, writes `encodeMessage`, reads one line through `LineDecoder`, and passes it to `parseResponse`. A `rid` mismatch, a schema failure or a closed socket → `EngineProtocolError`. `ok: false` → `EngineApiError`. No response within `timeoutMs` → `EngineUnreachableError`, and the connection is destroyed.
- Calls on one client are serialized through an internal promise chain. A second `call` waits for the first.
- `callEngine` opens a client, makes one call and always closes it (`finally`).

### `engine/src/paths.ts` addition

```typescript
export const MAX_SOCKET_PATH_BYTES = 103;
export function apiSocketPath(): string;   // path.join(appSupportDir(), 'engine.sock'); throws SocketPathTooLongError
export class SocketPathTooLongError extends Error {}
```

macOS limits `sun_path` to 104 bytes including the terminator. A temp `FRIDAY_ROOT` from `tempRoot()` is about 90 bytes. The check throws, naming the path and its length, rather than letting `listen` fail with a vague error.

### Type generation

`engine/scripts/api-codegen.ts`:

```typescript
export async function renderContractTypes(schemaFile: string): Promise<string>;
```

It calls `compile(schema, 'ApiMessage', { bannerComment: '/* Generated from contract/friday-api.schema.json by npm run gen:api. Do not edit. */', unreachableDefinitions: true, additionalProperties: false, format: false, strictIndexSignatures: true })`.

`engine/scripts/gen-api-types.ts` writes the output to `src/api/generated/contract-types.ts`.

`package.json` script: `"gen:api": "tsc -p tsconfig.json; node dist/scripts/gen-api-types.js"`. The `;` is deliberate: tsc still emits when a stale generated file causes type errors, so the generator can run and repair it.

### Fixtures

Each fixture file has this shape. The loader checks it and throws, naming the file, on any other shape:

```json
{
  "description": "plain sentence",
  "request": { "v": 1, "rid": "r-1", "method": "tasks.get", "params": { "task": "tk_pl4nqcxr7mzk3fwa" } },
  "response": { "v": 1, "rid": "r-1", "ok": true, "result": { } }
}
```

There are two optional keys. `"request_valid": false` marks a request that must fail validation. `"request_line": "<raw text>"` replaces `request` for unparsable input. All fixtures share one world, so values agree across files:

| Handle | Name | Job | Status | Notes |
|---|---|---|---|---|
| `tk_pl4nqcxr7mzk3fwa` | Pipelines ion!4657, failed unit tests | pipelines | needs feedback | one Mac run, cost 0.84; actions done, dismiss, open, resume |
| `tk_ad6hc5tqm2vy4rbe` | Ask Friday sc-47293, audit log export | ad-hoc | new | `created_by: agent`, `awaiting_approval: true`; actions approve, dismiss, open |
| `tk_rv3wz7kd2qe5nxpa` | Ready for your approval: roost!812 | reviews | needs feedback | actions done, dismiss, open, resume |
| `tk_mc5ty2bn6kqw3zda` | MR Comments ion!4702, review threads | mr-comments | done-auto | parent of the next row; actions open, resume; outward actions `reply_to_thread` done and `award_emoji` would |
| `tk_fx7ka3pm4wre2cyb` | Fix threads ion!4702, null check | mr-comments | done-auto | Bartleby run, `job_commit` and `job_folder_dirty: false` |
| `tk_rb2gs6vn3hdq7mxe` | Rebases roost!790, update from master | rebases | done-auto | no runs; actions open |

`ref_url` values use `https://gitlab.com/metarouter/<repo>/-/merge_requests/<iid>`. Fixture text must not trip FRI-1's repo scan, so it has no URL tail after the iid.

Files (`contract/fixtures/…`):
- `engine.status/running.json`, `engine.status/paused-usage.json` (`usage_paused_until` set, controls `pause`, `stop`), `engine.status/stopped.json` (controls `resume`)
- `engine.pause/ok.json`, `engine.resume/ok.json`, `engine.stop/ok.json`
- `tasks.needsMe/three-items.json` (rows 3, 1, 2 newest first), `tasks.needsMe/empty.json`
- `tasks.handled/default-range.json` (params `{}`, result echoes a 7-day range), `tasks.handled/search.json` (`search: "ion"`), `tasks.handled/reversed-range.json` (`invalid_value`, field `/from`)
- `tasks.get/parent-with-children.json`, `tasks.get/bartleby-child.json`, `tasks.get/not-found.json`
- `tasks.done/ok.json`, `tasks.done/closed-task.json` (`not_allowed`), `tasks.dismiss/ok.json`
- `tasks.approve/ok.json`, `tasks.approve/job-task.json` (`not_allowed`)
- `tasks.resumeCommand/mac.json` (`cd '<worktree>' && claude --resume '<uuid>'`), `tasks.resumeCommand/bartleby.json` (`ssh -t bartleby 'sudo -u quickwin -H bash -lc …'`), `tasks.resumeCommand/no-run.json` (`not_allowed`)
- `jobs.list/all-jobs.json` (five jobs: `ad-hoc` with `enabled`, `schedule` and `timezone` null and `editable_fields` `mode`, `model`, `budget_usd`; `pipelines` with a `problem` and `using_last_good: true`)
- `jobs.checkField/schedule.json` (three `next_runs`), `jobs.setField/model.json`, `jobs.setField/bad-cron.json` (`invalid_value`, field `schedule`), `jobs.setField/ad-hoc-schedule.json` (`not_allowed`)
- `settings.get/defaults.json` (Mac limit 2 and no Bartleby limit, `~/projects/Friday` expanded, three repos with `friday-tests` test-only on `main`), `settings.set/mac-limit.json`, `settings.set/missing-checkout.json` (`invalid_value`)
- `_envelope/not-json.json` (`request_line`, rid null, `bad_request`), `_envelope/unsupported-version.json`, `_envelope/unknown-method.json`, `_envelope/numeric-task.json` (`{"task": 42}`, `request_valid: false`, `bad_request` field `/task`)

Fixture paths use `/Users/mike/...` placeholders. Session ids are made-up UUIDs. There are no tokens.

### Test support

- `engine/test/support/contract-fixtures.ts` exports `interface Fixture { file: string; method: string; description: string; request?: unknown; request_line?: string; request_valid: boolean; response: ApiResponse }`, `fixturesDir()` and `loadFixtures(): Fixture[]` (sorted by path).
- `engine/test/support/fixture-server.ts` exports `startFixtureServer(socketPath: string, fixtures: Fixture[]): Promise<{ close(): Promise<void>; requests: ApiRequest[] }>`. It answers a request whose `method` and `params` deep-equal a fixture's with that fixture's response, with `rid` rewritten. It answers anything else with `engine_error` "no fixture for <method>". It never stays silent.

## Error Handling
- Schema file missing or invalid JSON → `ContractMissingError` with the path, at first use.
- Request line unparsable, wrong version, unknown method or bad params → `ContractViolation` with the right code. FRI-13 turns it into an error response with `violationResponse`, and the connection stays open.
- A line over 4 MiB → `MessageTooLargeError`. The connection is closed.
- Socket path too long → `SocketPathTooLongError`.
- Client cannot connect or times out → `EngineUnreachableError`. A bad response → `EngineProtocolError`. An engine refusal → `EngineApiError` carrying `ApiError`.
- An unknown enum value from a newer engine fails validation loudly (`EngineProtocolError`). Neither side drops it.

## Unit Test Specifications

All tests use `node:test` and `node:assert/strict`, with no plan or requirement IDs in names.

### Contract and fixtures (`test/api-contract.test.ts`)

| Case | Expected |
|---|---|
| Schema compiles under ajv strict mode | no error |
| Method list matches | the `MethodName` enum in the schema equals `METHODS` |
| Every method has a success fixture | each name in `METHODS` has at least one `ok: true` fixture; every folder is a method or `_envelope` |
| Valid requests validate | each fixture with `request` and `request_valid` true passes `parseRequest(JSON.stringify(request))` |
| Invalid requests are refused | each `request_valid: false` or `request_line` fixture throws `ContractViolation` whose code and field equal the fixture response's error |
| Responses validate | each `response` passes `parseResponse(..., method)` |
| `rid` echoes | `response.rid === request.rid`, and is null only for `request_line` fixtures |
| No id-named fields | walking every schema definition finds no property `id` or `*_id` |
| Handles only | in every valid request and every response, each value under `handle`, `task` or `parent.handle` matches the handle pattern; no key `id` or `*_id` appears |
| Shared world agrees | each handle's `name` is the same across all fixtures |
| Generated types are current | `renderContractTypes(schemaPath())` equals the committed `contract-types.ts` |
| Timestamps parse | every `Timestamp` value round-trips through `new Date(x).toISOString()` unchanged |

### Framing (`test/api-framing.test.ts`)

| Case | Input | Expected |
|---|---|---|
| Two messages in one chunk | `a\nb\n` | `['a','b']` |
| Message split across chunks | `{"x"` then `:1}\n` | one line |
| Split multibyte character | `é` split between chunks | decoded whole |
| Over limit | 2 KiB without newline, `maxBytes` 1024 | throws `MessageTooLargeError` |
| Truncated at end | `abc` then `end()` | throws `TruncatedMessageError` |
| Encode over limit | object over 4 MiB | throws `MessageTooLargeError` |

### Validation (`test/api-validate.test.ts`)

| Case | Input | Expected |
|---|---|---|
| Version first | `{"v":2,"rid":"a","method":"nope","params":{}}` | `unsupported_version`, rid `a` |
| Unknown method | `v` 1, method `tasks.merge` | `unknown_method` |
| Missing params | no `params` | `bad_request` |
| Extra param | `tasks.get` with `{ task, force: true }` | `bad_request`, field `/force` |
| Bad handle | `{ task: "tk_ABC" }` | `bad_request`, field `/task` |
| Disallowed job field | `jobs.setField` with `field: "profile"` | `bad_request` |
| Wrong value type | `jobs.setField` `budget_usd` with `"5"` | `bad_request` |
| Result checked per method | `checkResult('engine.status', { state: 'running' })` | throws, naming the missing field |

### Client (`test/api-client.test.ts`), against `startFixtureServer` under `tempRoot()`

| Case | Expected |
|---|---|
| Typed call | `callEngine('tasks.get', { task: 'tk_pl4nqcxr7mzk3fwa' })` returns the fixture's `TaskDetail` |
| Engine refusal | `tasks.approve` on the job task rejects with `EngineApiError`, `error.code` `not_allowed` |
| No socket | no server → `EngineUnreachableError` naming the socket path |
| Silent server | a server that accepts and never answers, `timeoutMs` 200 → `EngineUnreachableError` |
| Wrong rid | a server echoing another `rid` → `EngineProtocolError` |
| Off-contract result | a server returning `{}` for `engine.status` → `EngineProtocolError` |
| Serialized calls | two `call`s issued together on one client → both resolve, and the server saw them in order |
| One-shot closes | after `callEngine`, the server reports zero open connections |

### Paths (`test/paths.test.ts` additions)

| Case | Expected |
|---|---|
| Default socket | `HOME` temp, no override → `<home>/Library/Application Support/Friday/engine.sock` |
| Override | `tempRoot()` → `<root>/app-support/engine.sock` |
| Too long | `FRIDAY_ROOT` with a 120-character absolute path → `SocketPathTooLongError` naming the length |

### Key scenario: the app and engine disagree about a field
**Setup**: a developer renames `notes_first_line` in the schema but not in a fixture.
**Action**: `npm test`.
**Expected**: "Responses validate" fails, naming the fixture file and `/notes_first_line`, and "Generated types are current" fails until `npm run gen:api` runs. FRI-23's Swift fixture tests fail the same way, so neither side can ship the change alone.

## Notes
- Commit/MR title type: `feat`, because this adds a new contract and client module. Suggested title: `feat(contract): define the engine API schema, fixtures and client`.
- Build check: from `engine/`, `npm install`, `npm run gen:api`, `npm run check`.
- No existing IPC, validation or framing mechanism exists in the repo or the POC (codebase summary section 12, gap 4), so all of it is new. Ajv is chosen because the engine must refuse off-contract input at runtime, not only in tests.
- Peer credentials are not checked on the socket. The `0600` socket in a `0700` folder limits it to Mike's user. Mac agents run as Mike, but `mac-reader` allows no tool that can open a socket (03 FR-5), and the MCP server exposes only its own tools.
- No secret is involved. No loading, error or empty UI is involved; those states are FRI-24a's, fed by `EngineUnreachableError`, `EngineApiError` and empty `items`.

## Cross-plan notes
- Extends FRI-1:
  - adds `apiSocketPath()` to `paths.ts`, as FRI-1 invites for engine-owned paths;
  - adds `scripts/**/*` to `tsconfig.json`'s `include`;
  - adds generated-file ignores to ESLint and Prettier;
  - adds the first runtime dependency (`ajv`).
  - No FRI-1 name changes.
- FRI-3: the contract needs an opaque, stable per-task handle matching `^tk_[a-z2-7]{16}$`. Recommended: a `handle` column, unique, random from `crypto.randomBytes(10)` in lowercase base32, set at insert. The numeric `id` stays internal. Runs need `started_at`, which FRI-3 already plans.
- FRI-4 must use the job keys `reviews`, `mr-comments`, `pipelines`, `rebases`, `ad-hoc` and the field names in `JobField`. Its engine settings file must supply `run_limits.mac` (1 to 16; there is no Bartleby limit, D-38), `checkout_path` and the repo list (`project`, `default_branch`, `test_only`).
- FRI-13 serves exactly these 16 methods. It calls `parseRequest` per line and `checkResult` in its tests, owns every rule in the Methods table, and creates the socket at `apiSocketPath()` with mode `0600`.
- FRI-14 adds its methods to the same schema under a `mcp.` prefix. It adds an optional run-binding field to `RequestEnvelope` and fixtures under `contract/fixtures/mcp.*`. It uses `EngineClient`.
- FRI-15: the `friday status|pause|resume|stop` commands use `callEngine`. The service must run the engine from the repo checkout, because `schema.ts` reads `contract/` relative to `engine/dist`.
- FRI-23, the Swift side:
  - decode with snake_case keys;
  - dates with `ISO8601DateFormatter` using `.withFractionalSeconds`;
  - enums with the spec strings as raw values, with an unknown value treated as a load failure;
  - talk to the socket with `Network.framework` (`NWEndpoint.unix(path:)`), using newline framing;
  - read fixtures from `contract/fixtures/` through `#filePath`, because SwiftPM resources cannot sit outside a target folder;
  - check that each fixture's `response` decodes, and that each request it encodes equals the fixture's `request` as JSON.

## Code Comment Guidelines
Avoid comments in code. Details around why code was written or what it does belong in the git commit, not in the source files. Comments which are absolutely vital (security warnings, "do not edit" notes, a `gitleaks:allow` suppression marker on a fixture value) may be included in the source files. So-called 'step comments', i.e. '// initialize connection', '// provide user name', etc. should never be placed in source files. Never reference a spec, plan, or decision-record ID in a code comment, such as '// per AC-3' or '// see D-10'. The ID means nothing to a reader without that document open, and that context belongs in the plan or the git commit, not the source file. This rule applies equally to test names and descriptions (`it('...')`, `describe('...')`). Name the behavior under test, never the criterion or plan ID.

## Revision 2026-12-13

- D-38: Bartleby runs one task at a time with no editable limit. `EngineSettings.run_limits` now holds only `mac`, and `EngineSettingChange` loses the `run_limit_bartleby` variant (the schema's `oneOf` drops it, so a client that sends it gets `bad_request`). The `settings.get/defaults.json` fixture carries no Bartleby limit. The Settings window shows the fixed text "Bartleby: one task at a time" (FRI-26), which needs no contract field. `EngineStatus.running.bartleby` (a count of active runs) is unchanged.
