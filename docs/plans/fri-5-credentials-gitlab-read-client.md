# Implementation Plan: FRI-5 — Credentials and GitLab read client

## Executive Summary
This plan gives Friday's engine its keys and its way of talking to GitLab and Shortcut. Mike's GitLab and Shortcut tokens are kept in the Mac Keychain, set up through a command that never shows a token on a command line. A GitLab client reads what the jobs need: Mike's MRs, MRs he reviews, threads, emoji awards, pipelines, job logs and conflict status. It waits politely when GitLab says "too many requests". Every write it could ever send is checked against a short fixed list, so it can never merge, approve or close an MR. The POC's Shortcut client is ported too, reading its token from the Keychain, though no v1 job uses it yet.

## Spec Context
The engine is the only part that holds write credentials (01 Architecture, 01 Upstream Dependencies). 03 FR-1 puts the GitLab token (scope `api`) and the Shortcut token in the Keychain, never in a file, job or log. 02 FR-20 sets the HTTP 429 back-off. D-31 ports the Shortcut client with its token in the Keychain. This item builds the transport seam and the fake GitLab that later tests use (02 AT-5, 03 AT-5, AT-7, 05 AT-8, AT-11).

Catalog item: FRI-5 — Credentials and GitLab read client
Specification section: 03 Credentials (FR-1), 02 Limits (FR-20), 01 Architecture, 01 Upstream Dependencies, 03 FR-11 (write endpoints), D-31
Acceptance criteria addressed: 03 AC-6 — No merge, approve, or close path (client part: the client has no such endpoint and refuses every write outside a fixed list of seven)

Constraints observed:
- 01 DO-NOT-1, DO-NOT-2, DO-NOT-3: no merge, approve or close function exists. Every non-GET request passes `assertWriteAllowed`, in the client and again in the HTTPS transport. It refuses the POC's merge paths and auto-merge keys, approve paths and `state_event`, then refuses anything not on `ALLOWED_WRITES` (seven endpoints, none touching MR state). DELETE is not even in the method type.
- 01 DO-NOT-6: no real token anywhere. Tokens live in the Keychain. Test fixture tokens carry `// gitleaks:allow`. A token is written to the Keychain through `security -i` on stdin, never as a command-line argument. No token appears in an error message, log line or URL.
- 01 DO-NOT-5 (not owned here, respected): the client is engine-side. Nothing here reads a token from, or writes one to, the environment. The POC's `SHORTCUT_API_TOKEN` and token file are dropped. `gitHttpAuthEnv` is for the engine's own `git` processes only.
- 01 DO-NOT-4, DO-NOT-7, DO-NOT-8: not touched. No agent is started, no UI is added, nothing is installed.

## Dependencies
- **Blocked by**: FRI-1 (`engine/` layout, `exec.ts` `runCommand`/`runCommandOk`, `log.ts` `Logger`, `test/support/repo-scan-allowlist.ts`, lint rules).
- **Blocks**: FRI-6 (writes through `GitLabClient.write` on `ALLOWED_WRITES`), FRI-9 (fetches with `gitHttpAuthEnv`). Later users: FRI-11 prechecks and FRI-19 to FRI-22 (queries), FRI-14 (`gitlab_read` through `GitLabReader`), FRI-15 (`friday token setup`), FRI-18 (push with `gitHttpAuthEnv`).
- **Uses**: Node 22 global `fetch`, `AbortSignal.timeout`, `AbortSignal.any`, `/usr/bin/security`. No new npm dependency.
- **POC sources ported**: `src/gitlab.ts:5-31` (`assertNotMerge`, `MERGE_KEYS`, `pid`), `:33-36` (transport seam, made async), `:63-76` (`GitLab` get/write split), `src/mrs.ts:3-73` (types and read helpers, `newestByName`), `src/shortcut.ts:7-82` (`Story`, transport, `search`, `story`, `currentIterations`), `test/helpers.ts:17-38` (`FakeGitLab`), `test/core.test.ts:39-47`, `:177-180` (guard tests). Not ported: `GlabTransport` (`gitlab.ts:39-61`), `Actor` and its actions (`:78-153`, FRI-6), `shortcutToken` (`shortcut.ts:28-33`), `Shortcut.claim` and `ShortcutTransport.put` (`:25`, `:84-87`).

## File Changes

### New Files
- `engine/src/credentials/tokens.ts` — token kinds, format checks, `TokenStore`, `KeychainTokenStore`, `MemoryTokenStore`.
- `engine/src/credentials/token-setup.ts` — `runTokenSetup` for the `friday token setup` command, secret line reader, token verification.
- `engine/src/credentials/git-auth.ts` — `gitHttpAuthEnv` for the engine's own `git` over HTTPS.
- `engine/src/gitlab/errors.ts` — GitLab error classes.
- `engine/src/gitlab/write-guard.ts` — `assertWriteAllowed`, `ALLOWED_WRITES`, merge refusal.
- `engine/src/gitlab/transport.ts` — `GitLabTransport` seam, `HttpsGitLabTransport`, `splitApiPath`.
- `engine/src/gitlab/rate-gate.ts` — the shared 429 wait.
- `engine/src/gitlab/client.ts` — `GitLabClient`, `GitLabReader`.
- `engine/src/gitlab/types.ts` — GitLab data shapes.
- `engine/src/gitlab/queries.ts` — the read queries the jobs need.
- `engine/src/shortcut/client.ts` — Shortcut transport, HTTPS transport, `Shortcut`, `Story`.
- `engine/test/support/fake-gitlab.ts` — `FakeGitLab` transport double.
- `engine/test/support/fake-shortcut.ts` — `FakeShortcut` transport double.
- `engine/test/support/local-http.ts` — a 127.0.0.1 HTTP server helper for transport tests.
- Tests: `engine/test/credentials-tokens.test.ts`, `credentials-setup.test.ts`, `credentials-git-auth.test.ts`, `gitlab-write-guard.test.ts`, `gitlab-transport.test.ts`, `gitlab-client.test.ts`, `gitlab-queries.test.ts`, `shortcut-client.test.ts`.

### Modified Files
- `engine/test/support/repo-scan-allowlist.ts` — add the two entries in "Repo-scan allowlist" below.

## Implementation Details

### Tokens and the Keychain (`engine/src/credentials/tokens.ts`)

```typescript
export type TokenKind = 'gitlab' | 'shortcut';
export const KEYCHAIN_SERVICE = 'friday-engine';          // account is the TokenKind
export const SECURITY_BIN = '/usr/bin/security';

export function checkTokenFormat(kind: TokenKind, token: string): void;   // throws InvalidTokenFormatError
export function maskToken(token: string): string;                         // 'glpat-…' + last 4, for messages

export interface TokenStore {
  read(kind: TokenKind): Promise<string>;                 // throws TokenMissingError
  write(kind: TokenKind, token: string): Promise<void>;
}

export class KeychainTokenStore implements TokenStore {
  constructor(opts?: { keychain?: string; run?: typeof runCommand });
}
export class MemoryTokenStore implements TokenStore {
  constructor(initial?: Partial<Record<TokenKind, string>>);
}
export class TokenMissingError extends Error { constructor(readonly kind: TokenKind) }
export class InvalidTokenFormatError extends Error { constructor(readonly kind: TokenKind, reason: string) }
export class KeychainError extends Error { constructor(readonly op: 'read' | 'write', readonly code: number, detail: string) }
```

- Formats: GitLab `^glpat-[A-Za-z0-9._-]{20,200}$`; Shortcut a UUID, `^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$` (case-insensitive). The narrow character set also makes the `security -i` line below safe to build with no quoting.
- `read`: `runCommand(SECURITY_BIN, ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', kind, '-w', ...(keychain ? [keychain] : [])], { timeoutMs: 10_000 })`. Exit 0 → `stdout.trim()`, then `checkTokenFormat` (a malformed stored value is a loud `InvalidTokenFormatError`, not a silent use). Exit 44 (item not found, probed) → `TokenMissingError` whose message says to run `friday token setup <kind>`. Any other exit → `KeychainError` with the exit code and stderr (stderr never holds the password).
- `write`: `checkTokenFormat` first, then `runCommandOk(SECURITY_BIN, ['-i'], { input: \`add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${kind} -l "Friday ${kind} token" -w ${token}${keychain ? ' ' + keychain : ''}\n\`, timeoutMs: 10_000 })`. The token travels on stdin only; the process's argv is `security -i`. Probed on this Mac 2026-12-13 against a scratch keychain: add with `-U` works, the read returns the value, a missing item exits 44, and `security -i` exits non-zero when a command fails. On failure, rethrow as `KeychainError('write', …)` built from `result.code` and stderr only, never from the input.
- Both writing and reading go through `/usr/bin/security`, so the item's ACL already trusts the reader and the launchd engine reads with no Keychain prompt. The absolute path avoids launchd's short PATH.
- `MemoryTokenStore` is used by tests and by `runTokenSetup` to try a candidate token before saving it.

### Token setup (`engine/src/credentials/token-setup.ts`)

```typescript
export interface TokenSetupIo { input: NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?(on: boolean): void }; output: NodeJS.WritableStream }
export interface TokenSetupDeps {
  store?: TokenStore;                                         // default new KeychainTokenStore()
  verify?: (kind: TokenKind, token: string) => Promise<TokenCheck>;   // default verifyToken
  now?: () => Date;
}
export interface TokenCheck { account: string; scopes: string[] | null; expiresAt: string | null }

export async function readSecretLine(io: TokenSetupIo, prompt: string): Promise<string>;
export async function verifyToken(kind: TokenKind, token: string, opts?: { gitlabBaseUrl?: string; shortcutBaseUrl?: string; fetch?: typeof fetch }): Promise<TokenCheck>;
export async function runTokenSetup(kind: TokenKind, io: TokenSetupIo, deps?: TokenSetupDeps): Promise<string>;   // returns the summary line it printed
export class TokenRejectedError extends Error {}
```

- `readSecretLine`: when `input.isTTY`, print the prompt, `setRawMode(true)`, collect characters until Enter with no echo (Backspace removes one, Ctrl-C restores the mode and throws `TokenRejectedError('cancelled')`), then restore. Otherwise read all of stdin, so `pbpaste | friday token setup gitlab` works. Trim; an empty value throws.
- `verifyToken('gitlab')`: builds an `HttpsGitLabTransport` over `new MemoryTokenStore({ gitlab: token })` and a `GitLabClient`, then `GET user` (account = `username`) and `GET personal_access_tokens/self` (`scopes`, `expires_at`, `active`). Refuses with `TokenRejectedError` when the token is not active or `scopes` lacks `api` (03 FR-1). `verifyToken('shortcut')`: `GET /member` through `HttpsShortcutTransport`, account = `mention_name`.
- `runTokenSetup`: read → `checkTokenFormat` → `verify` → `store.write` → print one line, e.g. `GitLab token for mike.andersen saved to the Keychain (scopes: api, expires 2027-06-01).` When it expires within 14 days, add a warning line. The token itself is never printed, and a 401 from verification says "GitLab refused this token" without echoing it.
- FRI-15 wires `friday token setup gitlab|shortcut` to `runTokenSetup(kind, { input: process.stdin, output: process.stdout })`.

### Git over HTTPS for the engine (`engine/src/credentials/git-auth.ts`)

```typescript
export async function gitHttpAuthEnv(store: TokenStore, baseUrl?: string): Promise<Record<string, string>>;   // default 'https://gitlab.com/'
```

Returns `{ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.<baseUrl>.extraHeader', GIT_CONFIG_VALUE_0: 'Authorization: Basic <base64("oauth2:" + token)>', GIT_TERMINAL_PROMPT: '0' }`. FRI-9 and FRI-18 merge it into the `env` of the engine's own `git fetch`/`push` calls, so the token is in neither argv nor a config file. It must never be passed to an agent (FRI-10's scrubbed env is an allowlist, so it cannot leak there by default).

### Write guard (`engine/src/gitlab/write-guard.ts`)

```typescript
export type GitLabWriteEndpoint =
  'reply_to_thread' | 'resolve_thread' | 'award_emoji' | 'post_review_note' | 'post_mr_comment' | 'retry_job' | 'rebase_mr';
export interface AllowedWrite { endpoint: GitLabWriteEndpoint; method: 'POST' | 'PUT'; path: RegExp }
export const ALLOWED_WRITES: readonly AllowedWrite[];
export function assertWriteAllowed(method: string, apiPath: string, body?: unknown): GitLabWriteEndpoint;
```

`ALLOWED_WRITES` (`P` = `[^/]+`, an encoded project; ids are digits; a discussion id is `[0-9a-f]+`):

| Endpoint | Method | Path (anchored, no query) |
|---|---|---|
| `reply_to_thread` | POST | `projects/P/merge_requests/IID/discussions/D/notes` |
| `resolve_thread` | PUT | `projects/P/merge_requests/IID/discussions/D` |
| `award_emoji` | POST | `projects/P/merge_requests/IID/notes/N/award_emoji` |
| `post_review_note` | POST | `projects/P/merge_requests/IID/discussions` |
| `post_mr_comment` | POST | `projects/P/merge_requests/IID/notes` |
| `retry_job` | POST | `projects/P/jobs/J/retry` |
| `rebase_mr` | PUT | `projects/P/merge_requests/IID/rebase` |

`assertWriteAllowed` for any method other than `GET`:
1. Method must be `POST` or `PUT`, otherwise `WriteRefusedError`.
2. Ported POC refusal (`gitlab.ts:5-29`): a path matching the merge, `merge_ref` or `cancel_merge_when_pipeline_succeeds` routes, or the approve, unapprove and approvals routes, throws `MergeRefusedError`. So does any body key (walked recursively, as the POC does) or query key in `MERGE_KEYS` = the POC's four plus `state_event`. Body string values are not checked, so a reply that mentions auto-merge is allowed (POC test `core.test.ts:177-180`).
3. The path without its query must match one `ALLOWED_WRITES` row with the same method; otherwise `WriteRefusedError` naming method and path. Returns the endpoint name.

Write the route regexes with escaped slashes (`\/merge_requests\/`) and no quoted `/merge` or `/approve` tails, so this file trips only `gitlab-merge` (from the literal auto-merge key names) in FRI-1's repo scan.

### Transport (`engine/src/gitlab/transport.ts`)

```typescript
export type HttpMethod = 'GET' | 'POST' | 'PUT';
export interface TransportRequest {
  method: HttpMethod;
  path: string;                                  // validated by splitApiPath, relative to /api/v4/
  query: [string, string][];
  body?: unknown;                                // JSON-encoded when present
  accept: 'json' | 'text';
  signal?: AbortSignal;
}
export interface TransportResponse { status: number; headers: Record<string, string>; body: string }   // header names lower-case
export interface GitLabTransport { send(req: TransportRequest): Promise<TransportResponse> }

export const GITLAB_API = 'https://gitlab.com/api/v4';
export function splitApiPath(input: string): { path: string; query: [string, string][] };
export class HttpsGitLabTransport implements GitLabTransport {
  constructor(opts: { tokens: TokenStore; baseUrl?: string; timeoutMs?: number; maxResponseBytes?: number; fetch?: typeof fetch });
}
```

- `splitApiPath` throws `InvalidApiPathError` for a scheme or `//`, a leading `/`, a `..` or `.` segment, `#`, backslash, whitespace or control characters, or an empty path. A `?query` part is split into pairs. This is the one check FRI-14's `gitlab_read` relies on to keep agent paths inside the API.
- `baseUrl` must be `https:`, or `http:` only for host `127.0.0.1` (tests); anything else throws at construction.
- `send`: in order, `assertWriteAllowed` for non-GET (second layer), read the token (cached after the first read), `fetch(url, { method, headers: { 'PRIVATE-TOKEN': token, Accept, 'Content-Type' when body }, body, redirect: 'error', signal: AbortSignal.any([AbortSignal.timeout(timeoutMs ?? 30_000), req.signal].filter(Boolean)) })`. `redirect: 'error'` matters: fetch drops `Authorization` on a cross-origin redirect but would forward `PRIVATE-TOKEN`.
- Reads the body as text with a byte cap (`maxResponseBytes`, default 16 MiB, through the body stream reader); over the cap → `GitLabResponseError('too large')`.
- On 401 with a cached token, re-read the store once; if the token changed (Mike ran setup again), resend once. Otherwise return the 401.
- Network or timeout failure → `GitLabNetworkError(method, path, cause.message)`.

### Rate gate (`engine/src/gitlab/rate-gate.ts`)

```typescript
export class RateGate {
  constructor(opts?: { now?: () => number; sleep?: (ms: number, signal?: AbortSignal) => Promise<void>; maxInlineWaitMs?: number });  // default 120_000
  blockFor(ms: number): void;                     // keeps the later of the current and new unblock time
  blockedUntil(): number | null;
  wait(signal?: AbortSignal): Promise<void>;      // throws GitLabRateLimitedError(retryAt) when the remaining wait > maxInlineWaitMs
}
export function retryAfterMs(header: string | undefined, now: number): number;   // seconds or HTTP-date; missing or invalid → 60_000
```

Every client call awaits `wait()` first, so no GitLab call goes out before the unblock time (02 FR-20). Short waits happen inline. A long `Retry-After` fails each call at once with the retry time, instead of holding a precheck for an hour. FRI-11 treats that error as "skip this cycle".

### Client (`engine/src/gitlab/client.ts`)

```typescript
export type Query = Record<string, string | number | boolean | undefined>;
export interface CallOptions { signal?: AbortSignal }

export interface GitLabReader {
  get<T>(apiPath: string, query?: Query, opts?: CallOptions): Promise<T>;
  getAll<T>(apiPath: string, query?: Query, opts?: CallOptions & { maxPages?: number }): Promise<T[]>;
  getText(apiPath: string, query?: Query, opts?: CallOptions): Promise<string>;
}

export class GitLabClient implements GitLabReader {
  constructor(opts: { transport: GitLabTransport; logger?: Logger; gate?: RateGate; maxRateLimitRetries?: number });  // retries default 3
  write<T>(method: 'POST' | 'PUT', apiPath: string, body?: Record<string, unknown>, query?: Query): Promise<T>;
  reader(): GitLabReader;                          // a frozen object with only the three GET methods bound
}
export function createGitLabClient(opts?: { tokens?: TokenStore; logger?: Logger }): GitLabClient;   // Keychain + HTTPS, for the engine
```

- One private `call(method, apiPath, query, body, accept, signal)`: `splitApiPath`, merge `query` (undefined values dropped, booleans as `'true'`/`'false'`), `assertWriteAllowed` for writes, then a loop: `await gate.wait(signal)`, `transport.send`, and on 429 `gate.blockFor(retryAfterMs(headers['retry-after'], now))`, log a warning with method and path, and repeat, up to `maxRateLimitRetries`; then `GitLabRateLimitedError`. A 429 on a write is retried too: GitLab did not process it.
- Status mapping: 2xx → parse (`''` or 204 gives `null`; invalid JSON → `GitLabResponseError` with the status and the first 200 characters); 401 → `GitLabAuthError` ("run `friday token setup gitlab`"); 403 → `GitLabForbiddenError`; 404 → `GitLabNotFoundError`; others → `GitLabHttpError(status, method, path, excerpt)`. No retry on 5xx: a write may have landed, and the next cycle retries reads.
- `getAll`: sets `per_page=100` and `page=n` from 1, requires an array per page (`GitLabResponseError` otherwise), and follows `x-next-page` until it is empty or missing. More than `maxPages` (default 50) → `GitLabPaginationError`, not a silent cut.
- Logging: `debug` per call with method, path, status and milliseconds. Never the token or headers.

### Data shapes (`engine/src/gitlab/types.ts`)

Port POC `mrs.ts:3-42` and extend with the fields the jobs read:

```typescript
export interface GitLabUser { id: number; username: string; name?: string }
export interface MR {
  id: number; iid: number; project_id: number; title: string; description: string | null;
  state: string; draft: boolean; source_branch: string; target_branch: string; sha: string; web_url: string;
  author: GitLabUser; reviewers: GitLabUser[]; labels: string[];
  has_conflicts: boolean; detailed_merge_status: string; updated_at: string;
}
export interface MRDetail extends MR {
  diff_refs: { base_sha: string; head_sha: string; start_sha: string } | null;
  head_pipeline: Pipeline | null;
  rebase_in_progress?: boolean;
  merge_error: string | null;
}
export interface Pipeline { id: number; status: string; sha: string; ref: string; web_url: string; created_at: string }
export interface Job { id: number; name: string; stage: string; status: string; allow_failure: boolean; failure_reason?: string; web_url: string; created_at: string; retried?: boolean }
export interface Note {
  id: number; type: string | null; body: string; author: GitLabUser; created_at: string; updated_at: string;
  system: boolean; resolvable: boolean; resolved?: boolean; resolved_by?: GitLabUser | null;
  position?: { new_path?: string; new_line?: number | null; old_path?: string; old_line?: number | null } | null;
}
export interface Discussion { id: string; individual_note: boolean; notes: Note[] }
export interface AwardEmoji { id: number; name: string; user: GitLabUser }
export interface TokenInfo { id: number; name: string; scopes: string[]; active: boolean; expires_at: string | null }
```

### Read queries (`engine/src/gitlab/queries.ts`)

All take a `GitLabReader` first, so prechecks get read-only access.

```typescript
export const projectPath: (project: string) => string;                 // encodeURIComponent, POC pid
export function currentUser(gl: GitLabReader): Promise<GitLabUser>;   // GET user
export function tokenInfo(gl: GitLabReader): Promise<TokenInfo>;      // GET personal_access_tokens/self
export function openMrsByAuthor(gl: GitLabReader, project: string, authorId: number): Promise<MR[]>;      // state=opened, author_id; drafts included (05 FR-3)
export function openMrsAsReviewer(gl: GitLabReader, project: string, reviewerId: number): Promise<MR[]>;  // state=opened, reviewer_id; caller filters drafts and own MRs (05 FR-5)
export function mrDetail(gl: GitLabReader, project: string, iid: number, opts?: { includeRebaseInProgress?: boolean }): Promise<MRDetail>;
export function mrPipelines(gl: GitLabReader, project: string, iid: number): Promise<Pipeline[]>;
export function pipelineJobs(gl: GitLabReader, project: string, pipelineId: number): Promise<Job[]>;     // include_retried=true
export function newestByName(jobs: readonly Job[]): Map<string, Job>;                                  // ported as is
export function jobLog(gl: GitLabReader, project: string, jobId: number): Promise<string>;             // GET .../jobs/:id/trace as text
export function logTail(log: string, maxChars?: number): string;                                       // default 200_000, cut at a line start
export function discussions(gl: GitLabReader, project: string, iid: number): Promise<Discussion[]>;
export function noteAwards(gl: GitLabReader, project: string, iid: number, noteId: number): Promise<AwardEmoji[]>;
export function hasConflict(mr: Pick<MR, 'has_conflicts' | 'detailed_merge_status'>): boolean;          // has_conflicts || detailed_merge_status === 'conflict'
```

- "Mike" is the token's own user, from `currentUser`. No username is configured. FRI-11 caches it per engine run.
- Lists use `getAll` with `order_by=updated_at`. Each MR in a list or detail passes `assertMrShape` (`iid` a number, `sha`, `source_branch` and `target_branch` strings, `author.id` a number); a mismatch throws `GitLabResponseError` naming the field, so a changed API fails loudly. Other fields are not checked one by one: they are passed on, and a missing optional field is treated as absent.

### Shortcut client (`engine/src/shortcut/client.ts`)

```typescript
export const SHORTCUT_API = 'https://api.app.shortcut.com/api/v3';
export interface ShortcutTransport { get(apiPath: string, query?: Record<string, string>, signal?: AbortSignal): Promise<unknown> }
export class HttpsShortcutTransport implements ShortcutTransport {
  constructor(opts: { tokens: TokenStore; baseUrl?: string; timeoutMs?: number; fetch?: typeof fetch });   // timeout default 30_000
}
export class Shortcut {
  constructor(t: ShortcutTransport);
  search(query: string, max?: number): Promise<Story[]>;     // ported, default max 400
  story(id: number): Promise<Story>;
  currentIterations(): Promise<Set<number>>;
}
export function createShortcut(opts?: { tokens?: TokenStore }): Shortcut;
export class ShortcutHttpError extends Error { constructor(readonly status: number, method: string, apiPath: string, excerpt: string) }
```

- Port `Story` as is (`shortcut.ts:7-21`). The transport sends `Shortcut-Token` from `tokens.read('shortcut')`, uses `redirect: 'error'` and the same base-URL rule as GitLab, and is GET-only. The POC's `put` and `claim` are not ported: a Shortcut write is not an outward action in 03 FR-11, so it waits for the job that needs it.
- The `Shortcut` constructor has no default transport, so a test can never reach the real API by accident. `createShortcut` builds the Keychain-backed one.

### Test doubles

`engine/test/support/fake-gitlab.ts`, from POC `test/helpers.ts:17-38`, made async and stricter:

```typescript
export type FakeReply = unknown | { status: number; headers?: Record<string, string>; body?: unknown; text?: string };
export type FakeHandler = (req: TransportRequest) => FakeReply | Promise<FakeReply>;
export class FakeGitLab implements GitLabTransport {
  readonly calls: TransportRequest[];
  constructor(routes: [string, FakeHandler][], opts?: { unmatched?: 'throw' | 'empty'; pageSize?: number });
  writes(): TransportRequest[];
  static reply(status: number, body?: unknown, headers?: Record<string, string>): FakeReply;
}
export function fakeClient(fake: FakeGitLab, opts?: { gate?: RateGate }): GitLabClient;   // gate with an instant fake sleep
```

- Route keys are `"METHOD regex"`, matched against `path`. A plain value is a 200 JSON reply. When a GET handler returns an array and `pageSize` is set, the fake pages it and sets `x-next-page`.
- Unmatched requests throw `FakeRouteMissing` naming method and path (default), instead of the POC's silent `[]`/`{}`. `unmatched: 'empty'` keeps the POC behavior for precheck tests that ignore other calls.
- The fake also runs `assertWriteAllowed` on non-GET requests, as the real transport does, so tests cannot pass with a write the real path would refuse.

`engine/test/support/fake-shortcut.ts`: `FakeShortcut implements ShortcutTransport` with routes and `calls`, same style.
`engine/test/support/local-http.ts`: `startLocalServer(handler): Promise<{ url: string; requests: RecordedRequest[]; close(): Promise<void> }>` on `127.0.0.1:0`, built on `node:http`.

### Repo-scan allowlist

Add to `SCAN_ALLOWLIST`:
- `{ path: 'engine/src/gitlab/write-guard.ts', rules: ['gitlab-merge'], reason: 'Lists the auto-merge request keys that the client refuses.' }`
- `{ path: 'engine/test/gitlab-write-guard.test.ts', rules: ['gitlab-merge', 'gitlab-approve', 'gitlab-close'], reason: 'Checks that merge, approve and close requests are refused.' }`

The stale-entry check requires each listed rule to be hit. After building, run the repo-scan test. If a file trips a different set, set the entry to exactly the rules hit. Never add a file not listed here: build other strings from fragments instead.

## Error Handling
- No token in the Keychain → `TokenMissingError` naming `friday token setup <kind>`. The engine still starts. Calls fail and the cycle reports it (FRI-11).
- Stored token malformed → `InvalidTokenFormatError` (never used as is).
- `security` fails → `KeychainError` with exit code and stderr, no token.
- Setup: format bad, token inactive, missing `api` scope, or service refuses → `TokenRejectedError` with the reason, and nothing is written.
- Agent-supplied or malformed API path → `InvalidApiPathError`. Non-https base URL → thrown at construction.
- Write to a merge, approve or close route, or with an auto-merge or `state_event` key → `MergeRefusedError`. Any other write not on `ALLOWED_WRITES`, or DELETE/PATCH → `WriteRefusedError`. Both extend `GitLabRefusedError` and are thrown before any network call.
- 429 → wait per `Retry-After` (60 s default), up to 3 retries, then `GitLabRateLimitedError(retryAt)`. Wait longer than 2 minutes → immediate `GitLabRateLimitedError`.
- 401 → one token re-read, then `GitLabAuthError`. 403/404/other → typed errors with status, method, path and a 200-character excerpt.
- Redirect, timeout, network → `GitLabNetworkError`. Body over 16 MiB, bad JSON, non-array page, MR missing a required field → `GitLabResponseError`. Over 50 pages → `GitLabPaginationError`.
- All GitLab errors extend `GitLabError` in `errors.ts`. The base class is `class GitLabError extends Error { constructor(message: string) }`, and every subclass composes its plain-English message and passes it to `super(message)`. Later plans (FRI-18's `PushRejectedError`) rely on `new GitLabError(message)`. Messages never contain the token, and nothing here swallows an error.

## Unit Test Specifications
All tests use `node:test` and `node:assert/strict`. Fixture tokens are such as `'glpat-' + 'x'.repeat(20)` with `// gitleaks:allow` on the line. Names describe behavior, with no IDs.

### Tokens (`credentials-tokens.test.ts`)
| Case | Input | Expected |
|---|---|---|
| Formats | valid GitLab PAT and UUID; `abc`, a PAT with a space or a quote | first two pass; others throw `InvalidTokenFormatError` |
| Token never on argv | `KeychainTokenStore` with a recording `run`, `write('gitlab', t)` | args are exactly `['-i']`; `t` appears only in `input` |
| Read args | recording `run` returning code 0 | args `find-generic-password -s friday-engine -a gitlab -w` |
| Missing item | `run` returns code 44 | `TokenMissingError` whose message names `friday token setup gitlab` |
| Other failure | `run` returns code 51, stderr `x` | `KeychainError` with code 51; message lacks the token |
| Stored value malformed | `run` returns `nonsense` | `InvalidTokenFormatError` |
| Real Keychain round trip (darwin only, skipped elsewhere) | temp keychain from `security create-keychain -p <fixture>` (`// gitleaks:allow`), unlocked; write then read; deleted in `after` | read returns the token; `-U` write of a second token replaces it; user search list unchanged |
| Memory store | `read` of an unset kind | `TokenMissingError` |

### Token setup (`credentials-setup.test.ts`)
| Case | Input | Expected |
|---|---|---|
| Piped token | non-TTY stream with `token\n`, fake `verify` ok | `store.write` called once; output has account and scopes, not the token |
| TTY no echo | fake TTY stream sending characters, a Backspace, Enter | value correct; output holds only the prompt; raw mode restored |
| Ctrl-C | fake TTY sends `\u0003` | `TokenRejectedError('cancelled')`, raw mode restored, nothing written |
| Missing `api` scope | `verify` via `verifyToken` against `FakeGitLab`-backed fetch returning `scopes: ['read_api']` | `TokenRejectedError`; nothing written |
| Inactive token | `active: false` | `TokenRejectedError` |
| Expiry warning | `expires_at` 5 days after `now` | warning line printed |
| Shortcut verify | local server answers `/member` | account is the `mention_name`; request carried `Shortcut-Token` |

### Git auth (`credentials-git-auth.test.ts`)
| Case | Expected |
|---|---|
| Env shape | four keys; header decodes to `oauth2:<token>`; key scoped to `https://gitlab.com/` |
| Real git honors it | local server requiring Basic auth; `git ls-remote http://127.0.0.1:<port>/x.git` run through `runCommand` with `gitHttpAuthEnv(store, 'http://127.0.0.1:<port>/')` | server saw the header; `git`'s argv has no token |

### Write guard (`gitlab-write-guard.test.ts`)
| Case | Input | Expected |
|---|---|---|
| Each allowed write | one valid path per `ALLOWED_WRITES` row | returns that endpoint name |
| Merge route | `PUT projects/a%2Fb/merge_requests/5/merge` | `MergeRefusedError` |
| Merge-ref and cancel routes | POST to each | `MergeRefusedError` |
| Approve and unapprove | `POST .../merge_requests/5/approve`, `.../unapprove` | `MergeRefusedError` |
| Close | `PUT projects/a%2Fb/merge_requests/5` body `{ state_event: 'close' }` | `MergeRefusedError` |
| Auto-merge keys | each of the POC's four keys in body, nested, or query | `MergeRefusedError` |
| Reply text is not checked | reply body text mentioning auto_merge | allowed |
| MR edit | `PUT projects/a%2Fb/merge_requests/5` body `{ title: 'x' }` | `WriteRefusedError` |
| Unknown write | `POST projects/a%2Fb/jobs/9/play`, `POST projects/a%2Fb/merge_requests` | `WriteRefusedError` |
| Wrong method | `PUT` on the notes path; `DELETE` anything | `WriteRefusedError` |
| GET untouched | `GET .../merge_ref` | no throw |
| No allowed row can reach MR state | every `ALLOWED_WRITES` regex against `.../merge`, `.../approve`, `.../merge_requests/5` | no match |

### Transport (`gitlab-transport.test.ts`, local server)
| Case | Expected |
|---|---|
| Headers | `PRIVATE-TOKEN` set; token absent from URL; JSON body and `Content-Type` on writes |
| Refused write never sent | `send` of a merge PUT | `MergeRefusedError`; server saw no request |
| Redirect | server replies 302 to another port | `GitLabNetworkError`; second server saw nothing |
| Timeout | server never answers, `timeoutMs: 100` | `GitLabNetworkError` |
| Size cap | 2 KiB body, `maxResponseBytes: 1024` | `GitLabResponseError` |
| 401 then new token | store's token changed after first read | one resend with the new token |
| Bad base URL | `http://gitlab.com` | throws at construction |
| `splitApiPath` | `projects/1/x?a=1&b=2`; `https://h/x`, `/x`, `a/../b`, `a//b`, `a b`, `a#b` | pairs split; others throw `InvalidApiPathError` |

### Client and rate gate (`gitlab-client.test.ts`, `FakeGitLab`, fake clock)
| Case | Expected |
|---|---|
| 429 with `Retry-After: 7` then 200 | one fake sleep of 7000 ms; result returned; warning logged without token |
| 429 without header | sleep 60000 ms |
| HTTP-date `Retry-After` | sleep equals the date minus `now` |
| Gate shared | after a 429 on call A, call B made in the window waits too and is sent after the unblock time |
| Long wait | `Retry-After: 3600` | `GitLabRateLimitedError` with `retryAt`; later calls in the window fail with no request sent |
| Retry limit | four 429s | `GitLabRateLimitedError`; four requests |
| Pagination | 230 items, page size 100 | 230 items, three requests with `page` 1 to 3 |
| Page cap | `maxPages: 2`, three pages | `GitLabPaginationError` |
| Status mapping | 401, 403, 404, 500 | the four typed errors with status and path |
| Bad JSON | `text: '<html>'` | `GitLabResponseError` |
| Reader is read-only | `client.reader()` | has exactly `get`, `getAll`, `getText`; no `write` |
| Fake strictness | unmatched GET | `FakeRouteMissing` naming the path |

### Queries (`gitlab-queries.test.ts`, `FakeGitLab`)
| Case | Expected |
|---|---|
| Author MRs | query has `state=opened`, `author_id=<id>`, no draft filter; a draft MR is returned |
| Reviewer MRs | query has `reviewer_id=<id>` |
| Project encoding | `metarouter/ion` → `projects/metarouter%2Fion/...` |
| MR detail with rebase flag | `include_rebase_in_progress=true` sent; `diff_refs` returned |
| Shape check | MR without `sha` | `GitLabResponseError` naming `sha` |
| Pipeline jobs | `include_retried=true` sent |
| `newestByName` | two instances of one name | higher id kept (ported test) |
| Job log | text reply returned as string; `logTail` cuts at a line start and keeps the end |
| Conflict | `has_conflicts: true`, or `detailed_merge_status: 'conflict'` | true; `'need_rebase'` alone false |
| Discussions and awards | paged discussions; awards list for a note |
| No writes | after every query test | `fake.writes()` is empty |

### Shortcut (`shortcut-client.test.ts`)
| Case | Expected |
|---|---|
| Search pages | fake with `next` links | follows `next`, stops at `max` (ported behavior) |
| Current iterations | mix of statuses | only `started` ids |
| Token from store | local server | `Shortcut-Token` from `MemoryTokenStore`; `SHORTCUT_API_TOKEN` in `process.env` is ignored, and an empty store gives `TokenMissingError` |
| Error | 500 reply | `ShortcutHttpError` with status, no token in message |
| Redirect | 302 | error, not followed |

### Key scenario: a hostile path through `gitlab_read`
Setup: `client.reader()` over `FakeGitLab`.
Action: `get('../../oauth/token')`, then `get('https://evil.example/x')`.
Expected: both throw `InvalidApiPathError`; `fake.calls` is empty.

## Notes
- Commit/MR title type: `feat`. Suggested title: `feat(engine): add Keychain credentials, a GitLab client with write guard and the Shortcut client`.
- The engine reads tokens lazily, on its first GitLab or Shortcut call, and caches them in memory for the process. `friday token setup` then needs no engine restart, because a 401 triggers one re-read.
- `security add-generic-password -w <token>` would put the token on argv, and the prompt form needs a controlling terminal, which `exec.ts`'s detached children do not have. So `security -i` on stdin is used (probed).
- Existing mechanisms reused: `exec.ts` for `security` and `git`, `log.ts` for logging. Fetch-based HTTP is new: the POC used `glab` (`gitlab.ts:38`). This is the first HTTP client in the engine.
- No silent failures are specified. The two deliberate fallbacks: a missing `Retry-After` header means 60 s (the spec's rule), and unknown extra GitLab fields are passed through unchecked because the jobs do not read them.

## Cross-plan notes
- **FRI-1 (followed)**: uses `runCommand`/`runCommandOk`, `createLogger`/`Logger`, `tempRoot()`, and adds two exact-path allowlist entries. No new dependency, no `paths.ts` change.
- **FRI-2**: not imported (FRI-5 is blocked only by FRI-1). `GitLabWriteEndpoint` uses the seven GitLab API names from FRI-2's `OutwardAction`. The contract still has no token method, as FRI-2's note says.
- **Extension**: `gitHttpAuthEnv` is added here, though the catalog scope does not name it, because FRI-9 (blocked by FRI-5) needs authenticated fetches and FRI-18 pushes with the Keychain token (D-29).
- **Deviation from the catalog wording "port the POC's Shortcut client"**: ported read-only. `claim` (a story write) is dropped because 03 FR-11 lists no Shortcut action.
- **Ask: to FRI-6**: perform GitLab actions only through `GitLabClient.write` on the `ALLOWED_WRITES` paths. Adding a write means editing that table and its test.
- **Ask: to FRI-14**: `gitlab_read` calls `client.reader().get`/`getText` with the agent's path as is; `splitApiPath` refuses escapes.
- **Ask: to FRI-15**: `friday token setup gitlab|shortcut` calls `runTokenSetup(kind, { input: process.stdin, output: process.stdout })`.
- **Ask: to FRI-9 and FRI-18**: authenticate engine `git` with `gitHttpAuthEnv(store)` in `env`, never in argv or a clone's config.
- **Ask: to FRI-11**: get Mike's identity from `currentUser`. Treat `GitLabRateLimitedError` and `TokenMissingError` as "skip this cycle and report it", not a crash.

## Code Comment Guidelines
Avoid comments in code. Details around why code was written or what it does belong in the git commit, not in the source files. Comments which are absolutely vital (security warnings, "do not edit" notes, a `gitleaks:allow` suppression marker on a fixture value) may be included in the source files. So-called 'step comments', i.e. '// initialize connection', '// provide user name', etc. should never be placed in source files. Never reference a spec, plan, or decision-record ID in a code comment, such as '// per AC-3' or '// see D-10'. The ID means nothing to a reader without that document open, and that context belongs in the plan or the git commit, not the source file. This rule applies equally to test names and descriptions (`it('...')`, `describe('...')`). Name the behavior under test, never the criterion or plan ID.

## Revision 2026-12-13

- Review #3 part 1, directive 5: Error Handling now states the `GitLabError` base-class constructor, `constructor(message: string)`, and that every subclass passes a composed plain-English message to it, which FRI-18 relies on.
