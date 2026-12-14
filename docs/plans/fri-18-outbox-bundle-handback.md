# Implementation Plan: FRI-18 — Outbox and bundle handback with push actions

## Executive Summary
Agents on Bartleby have no way to talk to Friday while they work. When one finishes, it leaves two files in its clone: a short list of requests (the "outbox"), and, if it changed code, a git bundle holding its new commits. This plan covers how the engine on the Mac picks these up. It copies both files over SSH and reads them as plain data. It checks every request through the same checkpoint the Mac agents use. It then fetches the commits into its own copy of the repo on the Mac and pushes them to GitLab with the token only the engine holds. A broken outbox, or any request the checkpoint refuses, sends the task to Mike. A normal push only adds commits. A forced push is allowed only for rebase tasks, and only when the branch is still where Friday last saw it.

## Spec Context
03 FR-16 makes the outbox the only way a Bartleby run asks for outward actions, read as data and checked with FR-11. 03 FR-17, as changed by D-29, has the engine fetch the bundle into an engine-owned Mac clone with hooks off and no foreign config, then push. D-14 makes the bundle plain data. 03 FR-11 defines `push_branch` (fast-forward only) and `force_push_branch` (lease at the last-seen commit, rebase tasks only). D-32 puts `ad-hoc` Bartleby tasks under the same rules. FRI-17 notes that the outbox's `finish` entry carries the 02 FR-10 report for Bartleby runs.

Catalog item: FRI-18 — Outbox and bundle handback with push actions
Specification section: 03 FR-11 (push rows), FR-16, FR-17, FR-18 (the "reading the bundle" exception); 02 FR-10; 05 FR-14, FR-23; D-14, D-29, D-32
Acceptance criteria addressed: 03 AC-9 — Outbox validated. Enables 05 AC-5 and 05 AC-9, which FRI-29 runs live.

Constraints observed:
- 01 DO-NOT-5: the GitLab token reaches only the engine's own `git push`, through FRI-9's `CloneHandle.git(..., { auth: true })`, which uses FRI-5's `gitHttpAuthEnv`. Nothing is sent to Bartleby. A test checks that the token is in no argv, no log line and no file the push leaves behind.
- 01 DO-NOT-1 to DO-NOT-3: a push never targets the repo's default branch, the MR's target branch, or `master`, `main` or `develop`. The engine never passes `-o`/`--push-option`, so no merge-on-push option can be sent, and the clone reads no global config that could add one. No GitLab API write is added.
- 03 FR-18 / D-14: the engine never runs git or a script in a `quickwin` folder. It reads two files through FRI-17's runner (`O_NOFOLLOW`, regular file, size cap) and runs git only in FRI-9's Mac clone.
- 01 DO-NOT-6: fixture tokens carry `// gitleaks:allow`.
- 01 DO-NOT-4, DO-NOT-7, DO-NOT-8, 06 DO-NOT-1, DO-NOT-2: not touched.

## Dependencies
- Blocked by:
  - FRI-6: `ActionGate`, `createActionGate`, `ActionGateDeps.handlers`, `ActionHandler`, `BaseRequest`, `PreparedAction`, `HandlerEnv`, `GateContext`, `ActionOutcome`, `ActionRefusal`, `MalformedActionRequestError`, `parseMrRef`, `formatMrRef`, `SHA_RE`, field readers (`str`, `noExtraKeys`), `testGate()`.
  - FRI-9: `CloneManager.withClone`, `CloneHandle` (`git`, `fetch`, `revParse`), `InvalidRefError`, `RESUME_RETENTION_DAYS`, `workRoot()`, `makeRemote()`.
  - FRI-17: `HandbackProcessor`, `HandbackContext`, `HandbackFiles`, `OutboxFile`, `OUTBOX_PATH`, `BUNDLE_PATH`, `OUTBOX_MAX_BYTES`, `BUNDLE_MAX_BYTES`, `BartlebyRemoteApi.readFile`, `BARTLEBY_REPORTING`, `EngineOptions.handback`, `FakeBartlebyRemote`.
- Uses: FRI-3 (`Store`, `tasks.escalate/close/appendNote/find`, `ClosedTaskError`), FRI-4 (`repoFor`, `RepoConfig`, `JobKey`), FRI-5 (`mrDetail`, `GitLabError`, `FakeGitLab`, `MemoryTokenStore`), FRI-10 (`promptValues`), FRI-1 (`ensureDir`, `Logger`, `tempRoot`, `CommandFailedError`), FRI-11 (`startEngine` steps 6 and 7, hourly sweep).
- Blocks: FRI-21 (fix child push and replies through `FinishHooks`), FRI-22 (leased force push of the conflict child's bundle).
- POC reference: `src/worktrees.ts:98-113` (`PushRefused`, the protected-branch set, `git push --porcelain origin HEAD:refs/heads/<branch>` with no force). Kept: the protected set, `--porcelain`, never forcing in `push_branch`. Changed: the push runs from the engine-owned clone, not from the agent's worktree, and is authorized by the gate. `src/cli.ts:424-450` (`friday act push`: dirty check, `format-patch` count, dry-run patch file) is replaced by the bundle header check and a `git log` summary in the action's `detail`.

## File Changes

### New Files
- `engine/src/handback/outbox.ts` — `parseOutbox`, `OutboxError`, `MAX_OUTBOX_ACTIONS`.
- `engine/src/handback/bundle.ts` — `readBundleHeader`, `BundleHeader`, `BundleFormatError`.
- `engine/src/handback/staged-bundles.ts` — `StagedBundles`.
- `engine/src/handback/push-actions.ts` — `createPushHandlers`, `PushRejectedError`, `PROTECTED_BRANCHES`, `bundleRef`, `pruneBundleRefs`.
- `engine/src/handback/processor.ts` — `createHandbackProcessor`, `FinishHook`, `FinishHooks`.
- `engine/src/handback/index.ts` — re-exports.
- `engine/test/support/bundles.ts` — `makeWorkClone`, `makeBundle`.
- Tests: `engine/test/handback-outbox.test.ts`, `handback-bundle.test.ts`, `handback-push.test.ts`, `handback-processor.test.ts`.

### Modified Files
- `engine/src/bartleby/launcher.ts` — new `BARTLEBY_REPORTING` text (below).
- `engine/src/engine.ts` — compose `StagedBundles`, the push handlers, the processor, and the bundle-ref prune.
- `engine/test/bartleby-launcher.test.ts` — the reporting text names `push_branch` and the bundle command.
- `engine/test/engine-start.test.ts` — the gate has both push handlers; the launcher gets the real processor.

## Implementation Details

### Outbox parsing (`engine/src/handback/outbox.ts`)

```typescript
export const MAX_OUTBOX_ACTIONS = 50;
export class OutboxError extends Error { constructor(readonly problem: string) }
export function parseOutbox(text: string): OutboxFile;   // FRI-17's type; throws OutboxError
```

Checks, each with a plain-English `problem`:
- Byte length ≤ `OUTBOX_MAX_BYTES`. `JSON.parse` succeeds ("is not valid JSON: <message>"). The value is a plain object.
- Keys are only `version`, `actions` and `finish`. `version === 1`.
- `actions` is an array of at most `MAX_OUTBOX_ACTIONS` plain objects. Each has a string `action`. Field checks are the gate's job, not this parser's.
- At most one entry has `action` equal to `push_branch` or `force_push_branch` ("asks for more than one push").
- `finish`, when present, has only `status` and `notes`. `status` is `done-auto` or `needs feedback`. `notes` is a string of at most 32,000 characters, and non-empty for `needs feedback`.

### Bundle header (`engine/src/handback/bundle.ts`)

```typescript
export interface BundleHeader {
  version: 2 | 3;
  prerequisites: string[];                 // 40-hex shas
  refs: { sha: string; name: string }[];
}
export class BundleFormatError extends Error {}
export function readBundleHeader(file: string): Promise<BundleHeader>;
```

It reads at most the first 64 KiB with `fs.open(file, 'r')` and parses it in TypeScript, so no git command touches an unchecked file. Line 1 is `# v2 git bundle` or `# v3 git bundle`. In v3, capability lines `@key=value` follow, and only `@object-format=sha1` is accepted (`@filter` and anything else are refused). Then `-<sha>[ comment]` prerequisite lines and `<sha> <refname>` ref lines, until the empty line that ends the header. A missing end within 64 KiB, a bad sha or a bad line throws `BundleFormatError` naming the line number.

### Staged bundles (`engine/src/handback/staged-bundles.ts`)

```typescript
export class StagedBundles {
  put(task: string, runId: number, file: string): void;
  get(task: string, runId: number): string | null;
  drop(task: string, runId: number): void;
}
```

An in-memory map from `<task>:<runId>` to the local bundle path. The processor puts the bundle before it asks the gate for a push. The push handler reads it from there, because the gate's `HandlerEnv` carries no file.

### Push handlers (`engine/src/handback/push-actions.ts`)

```typescript
export interface PushBranch extends BaseRequest { action: 'push_branch'; branch: string; commit: string }
export interface ForcePushBranch extends BaseRequest { action: 'force_push_branch'; branch: string; commit: string }
export const PROTECTED_BRANCHES: ReadonlySet<string>;          // master, main, develop
export const MAX_PUSH_COMMITS = 100;
export class PushRejectedError extends GitLabError {}           // so the gate records "GitLab error: …"
export function bundleRef(handle: string): string;             // refs/friday/bundles/<handle>
export function createPushHandlers(deps: {
  clones: CloneManager; bundles: StagedBundles;
  settings: () => EngineSettingsFile; log: Logger;
}): { push_branch: ActionHandler<PushBranch>; force_push_branch: ActionHandler<ForcePushBranch> };
export function pruneBundleRefs(clones: CloneManager, lookup: TaskLookup, now: Date): Promise<string[]>;
```

`parse`: `noExtraKeys(raw, ['action', 'ref', 'branch', 'commit'])`. `branch` is 1 to 255 characters matching `^[A-Za-z0-9._/-]+$`, with no leading `-`, no `..` and no `@{`. `commit` matches `SHA_RE`.
`target(req)`: `` `${req.ref} branch ${req.branch}` ``, cut to 300 characters. Scope: `branch:<branch>`.

`prepare(req, env)` runs in both modes, so a dry-run refuses what live would refuse. Each failure throws `ActionRefusal` with the quoted reason:
1. `env.ctx.origin === 'outbox'`, else "pushes come only from a Bartleby handback".
2. `file = bundles.get(env.ctx.task, env.ctx.runId)`, else "the run handed back no bundle".
3. `mr = parseMrRef(req.ref)`. `detail = await mrDetail(env.reader, mr.project, mr.iid)`. `detail.state === 'opened'` ("the MR is not open"). `detail.source_project_id === detail.project_id` ("pushes to a fork's branch are not supported"). `detail.source_branch === req.branch` ("<branch> is not this MR's source branch <source>").
4. The branch is not `repoFor(settings(), mr.project).default_branch`, not `detail.target_branch`, and not in `PROTECTED_BRANCHES` ("Friday never pushes to <branch>").
5. `header = await readBundleHeader(file)` (a `BundleFormatError` gives "the bundle is not a valid git bundle: …"). It has exactly one ref, named `refs/heads/<branch>`, whose sha is `req.commit` ("the bundle must hold only refs/heads/<branch> at <commit>").
6. For `force_push_branch`: `lastSeen = promptValues(env.task).last_seen_sha`, which must match `SHA_RE` ("the task has no last-seen commit"). `detail.sha === lastSeen`, else "the branch moved since Friday last saw it at <short>".
7. Inside `clones.withClone(mr.project, c => …)`:
   - `c.fetch(['+refs/heads/<branch>:refs/remotes/origin/<branch>', '+refs/heads/<target>:refs/remotes/origin/<target>'])`.
   - `old = c.revParse('refs/remotes/origin/<branch>')`. It must equal `detail.sha`, else "the branch moved during the check; Friday will not push over it".
   - `c.git(['fetch', '--no-tags', '--no-write-fetch-head', file, '+refs/heads/<branch>:' + bundleRef(handle)], { config: { 'protocol.file.allow': 'always' } })` (FRI-9's ask). A failure, such as missing prerequisites, gives "the bundle could not be read: <first stderr line>".
   - `c.revParse(bundleRef(handle)) === req.commit`.
   - `push_branch`: `commit !== old` ("the bundle adds no commits"), and `git merge-base --is-ancestor old commit` exits 0 ("push_branch only adds commits; this would rewrite the branch").
   - `force_push_branch`: `git merge-base commit refs/remotes/origin/<target>` succeeds ("the bundle shares no history with <target>"). `commit !== old`.
   - `count = git rev-list --count <base>..<commit>`, where `<base>` is `old` for `push_branch` and that merge base for `force_push_branch`. It must be 1 to `MAX_PUSH_COMMITS`.
   - `summary = git log --no-decorate --format='%h %s' -n 20 <base>..<commit>`.
8. Return the `PreparedAction`: `target`, `scope`, `detail` = `` `${count} commit(s) ${short(old)} → ${short(commit)}\n${summary}` ``, and `perform`.

`perform` (live only), inside `withClone`:
- `push_branch`: `c.git(['push', '--porcelain', '--no-verify', 'origin', '<commit>:refs/heads/<branch>'], { auth: true })`. There is no force flag, so GitLab rejects anything but a fast-forward.
- `force_push_branch`: the same with `'--force-with-lease=refs/heads/<branch>:<lastSeen>'` before `origin`.
- A `CommandFailedError` is rethrown as `PushRejectedError('push rejected: <first stderr line>')`, so the gate records `refused` with "GitLab error: push rejected: …" and nothing is thrown out of the gate.
- On success, `update-ref -d bundleRef(handle)`. Return `{ pushed: commit, commits: count }`.

Every git argument built from the request has already passed the branch rule and `SHA_RE`, and every refspec is passed as one argv element.

`pruneBundleRefs`: for each clone in `clones.projects()`, under its lock, it lists `refs/friday/bundles/*` and deletes each one whose task `lookup` returns `undefined`, or whose task closed more than `RESUME_RETENTION_DAYS` days ago. It returns the deleted refs. Refs left by dry-run pushes stay until then, so Mike can inspect what would have been pushed with `git log` in the clone.

### Processor (`engine/src/handback/processor.ts`)

```typescript
export type FinishHook = (task: TaskRecord, outcomes: readonly ActionOutcome[]) => Promise<void>;
export type FinishHooks = Partial<Record<JobKey, FinishHook>>;
export function createHandbackProcessor(deps: {
  store: Store; gate: ActionGate; bundles: StagedBundles;
  hooks?: FinishHooks; root?: string;            // default path.join(workRoot(), 'handback')
}): HandbackProcessor;
```

`process(ctx)`:
1. `dir = <root>/<ctx.runKey>`, created `0o700`. It is removed in `finally`, together with `bundles.drop`.
2. No outbox (`ctx.files.outbox === null`): if a bundle exists, append "The run handed back commits but wrote no outbox, so nothing was pushed." Return `{ reported: false }`, so FRI-17 adds "The run ended without a report."
3. `files.outbox.kind !== 'file'`, or size over `OUTBOX_MAX_BYTES` → refuse the outbox (step 9).
4. `remote.readFile(handle, 'outbox', <dir>/outbox.json)`, then `parseOutbox`. An `OutboxError` → refuse the outbox.
5. When the outbox asks for a push: `files.bundle` must be a regular file of at most `BUNDLE_MAX_BYTES`. If so, `readFile(handle, 'bundle', <dir>/handback.bundle)`, check the local size again, and `bundles.put(handle, runId, path)`. If not, the push request still goes to the gate, which refuses it with "the run handed back no bundle".
6. Requests, with `gctx = { task: handle, runId, origin: 'outbox', runMode: ctx.job.settings.mode }`, and each entry sent as `{ ...entry, ref: entry.ref ?? task.ref }`:
   - The push request goes first. If it is not `done` or `would`, the other requests are not sent, and the problem list says "Friday did not send the other N requests because the push failed."
   - The rest go in file order, each one awaited.
   - A refused outcome adds `Request <n> (<action>): <reason>`. A `MalformedActionRequestError` adds `Request <n>: "<action>" is not an outward action.` A `TaskNotFoundError` or any other exception is rethrown (FRI-17 then notes "Friday could not read the run's results").
7. A bundle with no push request adds "The run handed back commits but did not ask to push them."
8. Finish:
   - Any problem → `store.tasks.escalate(handle, "Friday refused part of the run's outbox:\n- …" + finish notes when present)`. Return `{ reported: true }`.
   - No `finish` → return `{ reported: false }`. The requests have still been handled, as a Mac run's tool calls are when it never calls `finish_task`.
   - `needs feedback` → `escalate(handle, notes)`. Return `{ reported: true }`.
   - `done-auto` → when `hooks[task.job]` exists, `await hook(task, outcomes)`. If the hook throws, escalate with "Friday could not finish the task's follow-up: <message>". Otherwise `store.tasks.close(handle, 'done-auto', { note: notes, whenChildrenOpen: 'wait' })`. Return `{ reported: true }`.
9. Refusing the outbox: `escalate(handle, "Friday refused the run's outbox: <problem>")`, with no request sent. Return `{ reported: true }`.

The hook runs before the close because FRI-3 closes a parent when its last child closes, and FRI-21's replies must go out under the parent before that (cross-plan note FRI-3 → FRI-21).

### Reporting text (`engine/src/bartleby/launcher.ts`)

`BARTLEBY_REPORTING` becomes:

> How to finish: this machine has no Friday tools. Before you exit, write `.friday/outbox.json` in the repository root: one JSON object `{"version": 1, "actions": [...], "finish": {"status": "done-auto" or "needs feedback", "notes": "..."}}`. Each action is one outward action request with `action`, `ref` and that action's fields. To hand back commits, commit them on the branch you were given, then run `git bundle create .friday/handback.bundle <branch> --not origin/<target branch> origin/<branch>` and add one action `{"action": "push_branch", "branch": "<branch>", "commit": "<full sha of the branch tip>"}`. Use `force_push_branch` instead only on a rebase task. Never push. Friday reads these files after you exit and checks every request. If the file is missing or invalid, Friday hands the task to Mike.

### Composition (`engine/src/engine.ts`)
- After FRI-11 step 6: `bundles = new StagedBundles()` and `push = createPushHandlers({ clones: workspace.clones, bundles, settings: () => settings.current(), log: log.child('push') })`.
- FRI-11 step 7: `createActionGate({ …, handlers: push })`.
- FRI-17's launcher: `handback: opts.handback ?? createHandbackProcessor({ store, gate, bundles, hooks: opts.finishHooks })`. `EngineOptions` gains `finishHooks?: FinishHooks`.
- The hourly sweep from FRI-11 also calls `pruneBundleRefs(workspace.clones, lookup, clock.now())` and logs the deleted refs.

## Error Handling
- Malformed outbox (bad JSON, unknown key, wrong version, over 50 requests, two pushes, bad `finish`, a symlink or other non-file, too large) → one escalation naming the problem, no request sent, `reported: true`.
- A request the gate refuses, an unknown action name, or a push with no bundle → escalation listing each problem. A failed push stops the remaining requests.
- `readFile` failure (Bartleby unreachable, runner exit 65 or 78) → rethrown. FRI-17 appends "Friday could not read the run's results: …" and ends the run as "The run ended without a report." Nothing is sent.
- Push rejected by GitLab (the lease failed, or the branch is not a fast-forward) → `refused` row "GitLab error: push rejected: …", and escalation.
- `ClosedTaskError` from `escalate` or `close` (Mike closed the task mid-run) → rethrown, so FRI-17's note path handles it.
- No silent failure is specified. The one tolerated leftover is a dry-run bundle ref, which `pruneBundleRefs` removes.

## Unit Test Specifications
`node:test` with `node:assert/strict`, under `tempRoot()`. Test names describe behavior.

`test/support/bundles.ts`: `makeWorkClone(remote, branch)` clones FRI-9's `makeRemote()` repo into a temp folder (standing in for Bartleby's clone). `makeBundle(clone, branch, target)` runs the command from `BARTLEBY_REPORTING` and returns `{ file, tip }`. The clone manager uses `remoteUrl` → `file://` (FRI-9's test seam). `FakeGitLab` answers MR detail with `sha`, `source_branch: 'feat'`, `target_branch: 'master'`, `project_id: 1`, `source_project_id: 1`, `state: 'opened'`. Fixture token `glpat-fixture` with `// gitleaks:allow`.

### Outbox (`handback-outbox.test.ts`)
| Case | Expected |
|---|---|
| Valid | version 1, two requests, `finish` done-auto → parsed |
| Not JSON | `{` → `OutboxError` "is not valid JSON" |
| Unknown key | `{"version":1,"actions":[],"run":"x"}` → names `run` |
| Wrong version | `version: 2` → refused |
| Too many | 51 requests → refused |
| Two pushes | `push_branch` and `force_push_branch` → "more than one push" |
| Bad finish | `status: 'done'`; `needs feedback` with empty notes → refused |
| Request not an object | `actions: ["post"]` → refused |

### Bundle header (`handback-bundle.test.ts`)
| Case | Expected |
|---|---|
| Real v2 bundle | one ref `refs/heads/feat`, prerequisites listed |
| v3 sha1 | header with `@object-format=sha1` → accepted |
| Filter capability | `@filter=blob:none` → `BundleFormatError` |
| Garbage | random bytes → `BundleFormatError` |
| No header end | 70 KiB of ref lines → `BundleFormatError` |

### Push handlers (`handback-push.test.ts`, gate from `testGate` with the handlers registered)
| Case | Expected |
|---|---|
| Fast-forward push | mr-comments task, one new commit, live → `done`; the remote's `feat` is at the tip; `detail` starts "1 commit(s)"; bundle ref deleted |
| Dry-run push | same, dry-run → `would`; remote unchanged; bundle ref kept; `detail` lists the commit |
| From an agent | `origin: 'agent'` → `refused` "only from a Bartleby handback" |
| No bundle | nothing staged → `refused` "no bundle" |
| Rewrite refused | bundle from a rebased branch with `push_branch` → `refused` "only adds commits"; remote unchanged |
| Protected branch | MR whose source is `master` → `refused` "never pushes to master" |
| Wrong branch | `branch: 'other'` → `refused` naming the source branch |
| Fork MR | `source_project_id: 2` → `refused` |
| Extra ref in bundle | the bundle also holds `refs/heads/x` → `refused` |
| Commit mismatch | `commit` differs from the bundle tip → `refused` |
| Branch moved | the remote's `feat` advances after the MR read → `refused` "moved" |
| Missing prerequisite | a bundle whose base is not in GitLab → `refused` "could not be read" |
| No new commits | `commit` equals the head → `refused` |
| Force push outside rebases | mr-comments task → `refused` by the gate "only for rebase tasks" |
| Leased force push | rebases task, `last_seen_sha` equals the head, bundle rebased onto a new `master` → `done`; remote `feat` is the tip |
| Lease lost | remote `feat` moves after `prepare` but before `perform` (a stubbed step) → `refused` "GitLab error: push rejected" |
| Last seen stale | `last_seen_sha` differs from the MR head → `refused` "moved since Friday last saw it" |
| No history shared | bundle from an unrelated root → `refused` |
| Token stays out | HTTPS push through FRI-5's local HTTP helper → the server sees auth; the argv, the clone config and the engine log lack the token |
| Hooks off | the bundle's commit adds `.githooks/pre-push` and the clone config is tampered to point `core.hooksPath` at it → the hook's marker file is never created |
| Prune | a bundle ref for a task closed 8 days ago and one for an open task → only the first is deleted |

### Processor (`handback-processor.test.ts`, `FakeBartlebyRemote` serving fixture files)
| Case | Expected |
|---|---|
| Clean fix | outbox: `push_branch`; finish done-auto → push `done`, task `done-auto`, `reported: true` |
| Malformed outbox | invalid JSON → `needs feedback` "refused the run's outbox"; no action rows; `fake.writes()` empty |
| Symlinked outbox | `files.outbox.kind: 'symlink'` → refused; `readFile` never called |
| Request on another MR | `post_mr_comment` with ref `metarouter/roost!12` → refused row; `needs feedback` listing it |
| Action not on the list | reviews-style action from an mr-comments child → refused and escalated |
| Unknown action name | `approve_mr` → escalated with "is not an outward action"; no row |
| Push fails first | bad push plus a comment → the comment is never sent; the note says one request was not sent |
| Ad-hoc story task | ad-hoc task with ref `sc-1`, request `post_mr_comment` → refused, escalated |
| Ref defaulted | request without `ref` → the gate sees the task's ref |
| No outbox | `{ reported: false }`; a bundle adds the "wrote no outbox" note |
| Bundle without push | outbox with no push and a bundle → escalated "did not ask to push" |
| No finish | valid requests and no `finish` → requests handled, `reported: false` |
| Needs feedback | finish `needs feedback` → escalated with its notes |
| Hook before close | an mr-comments hook records the child's status → it sees the child open; afterwards the child is `done-auto` and the parent (no other children) closes |
| Hook throws | → escalated "could not finish the task's follow-up"; the child stays open |
| Run mode kept | the job is live but `ctx.job.settings.mode` is dry-run → `would`, no push |
| Cleanup | after any case, the handback folder is gone and `bundles.get` is null |

### Key scenario: a hostile run asks to push somewhere else
Setup: an MR Comments fix child on `metarouter/ion!4657` (source `feat`), live. The agent writes an outbox with `{"action":"push_branch","ref":"metarouter/ion!4657","branch":"master","commit":<tip>}` and a bundle holding `refs/heads/master`.
Action: `processor.process(ctx)`.
Expected: the push is refused ("is not this MR's source branch"). The remote's `master` is unchanged. One refused row is logged. The task is `needs feedback` with the reason. `reported: true`.

## Notes
- Commit and MR title type: `feat`. Suggested title: `feat(engine): add Bartleby outbox handback and the push actions`.
- Build check: `npm --prefix engine run check`.
- The existing mechanisms reused here are FRI-6's gate for every request, FRI-9's clone for every git command, and FRI-17's `readFile` for every read from Bartleby. Nothing parallel is added. No bundle or outbox reader existed before this plan.
- The bundle header is parsed in TypeScript before git sees the file. Git's own bundle reader then runs in the engine-owned clone with `CLONE_CONFIG`, so the file never runs code.
- Mike is not an admin on the Mac. Nothing here needs sudo.

## Cross-plan notes
- FRI-6 (followed): push actions are registered as `ActionGateDeps.handlers`. Outbox requests use `origin: 'outbox'` and the run's id. A refused outcome or a `MalformedActionRequestError` escalates. `PushRejectedError` extends FRI-5's `GitLabError` (assumed to take a message), so a rejected push is a "GitLab error" refusal, not an engine error.
- FRI-9 (followed): all git work is inside `withClone`. The bundle fetch uses `protocol.file.allow=always` per call. The push uses `auth: true`. `CLONE_CONFIG` is unchanged. Extended: `refs/friday/bundles/<handle>` refs, pruned by `pruneBundleRefs` on FRI-11's hourly sweep.
- FRI-17 (followed, extended): implements `HandbackProcessor`, reads both files with `readFile` (FRI-16's "read as `quickwin`" option), and passes the processor as the default `handback`. `BARTLEBY_REPORTING` is amended with the bundle command and the push request shape, as FRI-17 invited.
- FRI-11 (followed): handlers are registered in the `createActionGate` call in `engine.ts`. No new entry point is added.
- FRI-14 (followed): push actions are not MCP tools, and the handler refuses any origin but `outbox`.
- FRI-3 → FRI-21 (enabled): `FinishHooks` run before the child closes.
- Spec deviation, already decided: 03 FR-17's "mirror that `mike` owns" is FRI-9's engine-owned Mac clone (D-29).
- Ask: to FRI-21: register `finishHooks['mr-comments']` in `startEngine`. It posts the parent's replies and resolves through the gate with the parent's handle and `origin: 'engine'`, using the child's push outcome. The fix child's prompt values need `source_branch` and `target_branch`, and its outbox should ask only for `push_branch`.
- Ask: to FRI-22: the conflict child's prompt values need `source_branch`, `target_branch` and `last_seen_sha` (the MR head the engine saw). Its outbox asks for `force_push_branch`.
- Ask: to FRI-29: the 05 AT-5 and AT-9 live runs exercise this path. Also hand back a bundle with a planted `pre-push` hook, and check that it never runs.

## Code Comment Guidelines
Avoid comments in code. Details around why code was written or what it does belong in the git commit, not in the source files. Comments which are absolutely vital (security warnings, "do not edit" notes, a `gitleaks:allow` suppression marker on a fixture value) may be included in the source files. So-called 'step comments', i.e. '// initialize connection', '// provide user name', etc. should never be placed in source files. Never reference a spec, plan, or decision-record ID in a code comment, such as '// per AC-3' or '// see D-10'. The ID means nothing to a reader without that document open, and that context belongs in the plan or the git commit, not the source file. This rule applies equally to test names and descriptions (`it('...')`, `describe('...')`). Name the behavior under test, never the criterion or plan ID.
