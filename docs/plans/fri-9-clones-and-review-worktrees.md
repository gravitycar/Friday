# Implementation Plan: FRI-9 — Engine-owned clones and review worktrees

## Executive Summary
Friday's Mac agents read an MR's code in a folder that holds exactly that MR's latest commit. This plan gives the engine its own copy of each repo (Ion, Roost and the test project) on the Mac, kept apart from Mike's working repos. From that copy it makes one read-only folder per task at the MR's head commit. An Ask Friday task that is not about an MR gets an empty folder instead. Folders are kept while Mike may still want to resume the task's session, and are then removed. The same engine copy is where Bartleby's finished work is later fetched and pushed from (FRI-18).

## Spec Context
05 FR-6 has Reviews work "in a read-only worktree at the MR head", and 03 FR-5 limits `mac-reader` to the task's worktree. D-29 moves the bundle fetch and push to an engine-owned Mac clone, so this item provides that clone. D-32 gives `ad-hoc` tasks a Mac working folder. 02 FR-6 and 04 FR-6 build Resume from the run's folder, so the folder must outlive the run.

Catalog item: FRI-9 — Engine-owned clones and review worktrees
Specification section: 05 FR-6; 03 FR-5, FR-8, FR-17 (as changed by D-29); 02 FR-6, FR-24; 04 FR-6, FR-8; D-29, D-32
Acceptance criteria addressed: none owned. It enables 05 AC-1 and 03 AC-2 (FRI-29 runs them).

Constraints observed:
- 01 DO-NOT-5: no agent gets a credential from this item. The token reaches the engine's own `git` only through FRI-5's `gitHttpAuthEnv`, passed in `env`. The remote URL has no user info. Nothing is written to a clone's config, a worktree or a log that holds a token. A test checks the clone's config and the worktree files for the fixture token.
- 03 FR-8 (respected): the engine's `git` reads no global or system config, runs no hooks, uses no filter or LFS driver, does not follow submodules, and checks symlinks out as plain files. So a hostile MR cannot run code in the engine or point a worktree file at `~/.ssh`.
- 01 DO-NOT-1 to DO-NOT-4, DO-NOT-6 to DO-NOT-8: not touched. No push, no GitLab write, no agent start, nothing installed outside Friday's own folders.

## Dependencies
- Blocked by: FRI-4 (`EngineSettingsFile`, `repoFor`, `UnknownRepoError`), FRI-5 (`TokenStore`, `gitHttpAuthEnv`, `GitLabReader`, `mrDetail`, `projectPath`, `FakeGitLab`, `fakeClient`).
- Uses: FRI-1 (`runCommandOk`, `CommandFailedError`, `ensureDir`, `fridayRoot`, `expandHome`, `createLogger`, `tempRoot`), FRI-7 (`MAC_READER_DENIED_READS`, and `buildProfileRules` in one test). FRI-7 is earlier in the build order. Nothing here imports FRI-3 or FRI-6: task state comes in through a lookup function, and the MR target is a plain `{ project, iid }`.
- Blocks: FRI-10 (working folder per run), FRI-18 (clone for bundle fetch and push).
- POC reference: `plugins/friday/src/worktrees.ts:14-28` (detached worktree, refresh by `checkout --detach --force`), `:46-50` (`worktree remove --force`, then `rm`, then `prune`), `:30` (one folder per project and key). Not ported: the clone source (`config.ts:46-52`, Mike's own `~/metarouter/<repo>`), the branch fetch (`worktrees.ts:15`, which fetches the source branch and so misses fork MRs), `git clean` (the folder is read-only to agents), and `branchBusy`/`claudeSessionDirs` (`:73-96`), which only matter in Mike's clones. `pushBranch` (`:106-113`) is FRI-18's concern.
- Probed on this Mac on 2026-12-13 (git 2.50.1): a bare clone with `GIT_CONFIG_GLOBAL=/dev/null` and `GIT_CONFIG_NOSYSTEM=1`, a fetch of `refs/merge-requests/<iid>/head` into `refs/friday/tasks/<handle>`, and `worktree add --detach` from it. With `core.symlinks=false` only on the command line, a later plain `git status` shows the symlink as a type change. With it stored in the clone's config, status is clean. So the clone config is written, not only passed with `-c`. A bundle fetch under `protocol.allow=never` fails with "transport 'file' not allowed", which FRI-18 must allow per call.

## File Changes

### New Files
- `engine/src/workspace/git.ts` — the engine's `git` runner, its environment and the clone config
- `engine/src/workspace/mutex.ts` — `KeyedMutex`
- `engine/src/workspace/clones.ts` — `CloneManager`, `CloneHandle`
- `engine/src/workspace/work-folders.ts` — `WorkFolders`: worktrees, scratch folders, leases, removal and sweep
- `engine/src/workspace/errors.ts` — error classes
- `engine/src/workspace/index.ts` — re-exports and `createWorkspace`
- `engine/test/support/git-fixtures.ts` — a local "GitLab" repo with MR refs
- Tests: `engine/test/workspace-git.test.ts`, `workspace-clones.test.ts`, `workspace-work-folders.test.ts`, `workspace-sweep.test.ts`

### Modified Files
- `engine/src/paths.ts` — add `workRoot()`
- `engine/test/paths.test.ts` — cases for it

## Implementation Details

### Work root (`engine/src/paths.ts`)

```typescript
export function workRoot(): string;   // ~/Library/Friday, or $FRIDAY_ROOT/work
```

Layout: `<workRoot>/clones/<group>/<name>.git`, `<workRoot>/worktrees/<handle>`, `<workRoot>/scratch/<handle>`. FRI-10 adds its run snapshots under the same root.

The root is not under `appSupportDir()`. `~/Library/Application Support` has a space, which FRI-7's path rule refuses, and 03 FR-5 denies `mac-reader` reads of `~/Library/Application Support/Friday/`. `~/Library/Caches` was rejected because macOS may purge it, and Resume needs the folder. Paths are computed only, as with the other helpers.

### Engine git (`engine/src/workspace/git.ts`)

```typescript
export const MIN_GIT_VERSION: readonly [number, number] = [2, 32];   // GIT_CONFIG_GLOBAL needs 2.32
export const WORK_PATH_RE = /^\/[A-Za-z0-9_./@+-]+$/;               // the path rule from FRI-7's profiles
export const CLONE_CONFIG: Readonly<Record<string, string>> = {
  'core.hooksPath': '/dev/null',
  'core.symlinks': 'false',
  'core.fsmonitor': 'false',
  'core.attributesFile': '/dev/null',
  'core.excludesFile': '/dev/null',
  'submodule.recurse': 'false',
  'fetch.recurseSubmodules': 'false',
  'protocol.allow': 'never',
  'protocol.https.allow': 'always',
  'gc.autoDetach': 'false',
  'maintenance.auto': 'false',
  'advice.detachedHead': 'false',
};
export interface GitRunOptions {
  env?: Readonly<Record<string, string>>;      // merged over engineGitEnv(); used for gitHttpAuthEnv
  config?: Readonly<Record<string, string>>;   // merged over CLONE_CONFIG, passed as -c
  timeoutMs?: number;                          // default 300_000
  signal?: AbortSignal;
}
export function engineGitEnv(): Record<string, string>;
export function runGit(args: readonly string[], opts?: GitRunOptions): Promise<string>;   // stdout
export function checkGitVersion(): Promise<string>;      // throws GitTooOldError
export function assertWorkPath(p: string): void;         // throws UnsafeWorkPathError
```

- `engineGitEnv()` is built from nothing, not from `process.env`: `PATH` (from `process.env.PATH`, else `/usr/bin:/bin`), `HOME`, `TMPDIR`, `LANG=C`, `LC_ALL=C`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_ATTR_NOSYSTEM=1`, `GIT_TERMINAL_PROMPT=0`, `GIT_LFS_SKIP_SMUDGE=1`. So a `GIT_DIR`, `GIT_SSH_COMMAND` or askpass in the engine's environment, and anything in Mike's `~/.gitconfig` (credential helpers, aliases, filters, `includeIf`), never reaches the engine's git.
- `runGit` calls `runCommandOk('git', [...flatten -c k=v for CLONE_CONFIG merged with opts.config, ...args], { env: { ...engineGitEnv(), ...opts.env }, timeoutMs, signal })`. Every command gets the full config on its command line, whatever the clone's own config says.
- `assertWorkPath(p)` requires `path.isAbsolute(p)`, `p === path.normalize(p)`, `WORK_PATH_RE`, and that `p` is not equal to, inside, or a parent of any `MAC_READER_DENIED_READS` entry expanded with `expandHome`. Each check names the failing rule in the error.

### Keyed mutex (`engine/src/workspace/mutex.ts`)

```typescript
export class KeyedMutex { run<T>(key: string, fn: () => Promise<T>): Promise<T> }
```

A promise chain per key, removed when idle. Keys are `clone:<project>` and `task:<handle>`. A caller that needs both takes `task:` first, then `clone:`, so they cannot deadlock. Git takes `index.lock` and ref locks per repository, so two fetches or a fetch and a `worktree add` on one clone would fail if run at once.

### Clones (`engine/src/workspace/clones.ts`)

```typescript
export interface CloneManagerOptions {
  settings: () => EngineSettingsFile;            // live engine settings (FRI-4)
  tokens: TokenStore;                            // FRI-5
  root?: string;                                 // default path.join(workRoot(), 'clones')
  remoteUrl?: (project: string) => string;       // tests only; default `https://gitlab.com/${project}.git`
  logger?: Logger;
  mutex?: KeyedMutex;
}
export interface CloneGitOptions extends Omit<GitRunOptions, 'env'> { auth?: boolean }
export interface CloneHandle {
  readonly project: string;
  readonly gitDir: string;                                      // realpath
  git(args: readonly string[], opts?: CloneGitOptions): Promise<string>;   // prefixes --git-dir=<gitDir>
  fetch(refspecs: readonly string[], opts?: { signal?: AbortSignal }): Promise<void>;
  revParse(ref: string): Promise<string | null>;               // full sha, or null when missing
  hasCommit(sha: string): Promise<boolean>;
}
export class CloneManager {
  constructor(opts: CloneManagerOptions);
  clonePath(project: string): string;                           // throws UnknownRepoError, UnsafeWorkPathError
  ensureClone(project: string, signal?: AbortSignal): Promise<string>;
  withClone<T>(project: string, fn: (c: CloneHandle) => Promise<T>, signal?: AbortSignal): Promise<T>;
  projects(): string[];                                         // configured projects that have a clone on disk
}
```

- `clonePath`: `repoFor(settings(), project)` first, so only a configured repo gets a clone. Then each `/`-separated segment must not be `.` or `..` (FRI-4's project pattern allows them), the result is `<root>/<project>.git`, and it must pass `assertWorkPath` and lie inside `root`.
- `ensureClone(project)` runs under `clone:<project>`:
  1. `ensureDir(root)`. `lstat` of `root` and of the clone path must not be a symlink (`UnsafeWorkPathError`).
  2. If the clone exists: `git rev-parse --is-bare-repository` must print `true`, and `config --get remote.origin.url` must equal `remoteUrl(project)`. Otherwise it throws `CloneMismatchError` naming the path, and nothing is deleted: a clone the engine did not make is Mike's to inspect. Then it writes every `CLONE_CONFIG` key with `git config <k> <v>`, so a changed key is put back.
  3. If it does not exist: it removes any `<path>.partial-*` left by a crash. It runs `git clone --bare --no-tags` with `--config k=v` for each `CLONE_CONFIG` key, `auth: true`, and a 30-minute timeout into `<path>.partial-<8 hex>`, then `rename`s it to `<path>`. A failed clone removes the partial folder and rethrows.
- `CloneHandle.git` with `auth: true` merges `await gitHttpAuthEnv(tokens, origin + '/')` into `env`, where `origin` is `new URL(remoteUrl(project)).origin`. A `file:` remote (tests) gets no auth and the config `protocol.file.allow=always`. `https:` is the only other scheme accepted. Anything else throws `UnsafeRemoteError`.
- `fetch(refspecs)` is `git fetch --no-tags --no-write-fetch-head origin ...refspecs` with `auth: true`. Each refspec must match `^\+?[A-Za-z0-9_./-]+:refs\/(friday|remotes\/origin)\/[A-Za-z0-9_./-]+$`, with no `..`, `*` or leading `-` (`InvalidRefError`).
- `withClone` runs `ensureClone`, then `fn` with a handle, all under `clone:<project>`. `ensureClone` called alone takes the same lock.

### Work folders (`engine/src/workspace/work-folders.ts`)

```typescript
export interface MrTarget { project: string; iid: number }      // the same shape as FRI-6's MrRef
export interface WorktreeFolder {
  kind: 'worktree'; handle: string; path: string;                // realpath
  project: string; iid: number; headSha: string; targetBranch: string; targetSha: string;
}
export interface ScratchFolder { kind: 'scratch'; handle: string; path: string }
export type WorkFolder = WorktreeFolder | ScratchFolder;
export type TaskLookup = (handle: string) => { closedAt: string | null } | undefined;   // closedAt null means open
export interface Lease { readonly handle: string; release(): void }
export interface SweepReport { removed: string[]; kept: string[]; failed: { name: string; error: string }[] }

export const RESUME_RETENTION_DAYS = 7;
export const HANDLE_RE = /^tk_[a-z2-7]{16}$/;                     // FRI-3's handle

export interface WorkFoldersOptions {
  clones: CloneManager; gitlab: GitLabReader; root?: string;     // default workRoot()
  retentionDays?: number; now?: () => Date; logger?: Logger; mutex?: KeyedMutex;
}
export class WorkFolders {
  constructor(opts: WorkFoldersOptions);
  init(): Promise<void>;
  prepareMrWorktree(handle: string, mr: MrTarget, opts?: { expectedHeadSha?: string; signal?: AbortSignal }): Promise<WorktreeFolder>;
  prepareScratch(handle: string): Promise<ScratchFolder>;
  prepareFor(handle: string, mr: MrTarget | null, opts?: { expectedHeadSha?: string; signal?: AbortSignal }): Promise<WorkFolder>;
  exists(folder: string): Promise<boolean>;
  lease(handle: string): Lease;
  remove(handle: string): Promise<boolean>;
  sweep(lookup: TaskLookup): Promise<SweepReport>;
}
```

- `init()`: `checkGitVersion()`, `assertWorkPath(realpath(root))`, `ensureDir` for `worktrees/` and `scratch/` (mode `0o700`), and refuses a symlinked root or subfolder. The engine calls it once at start and does not run Mac tasks if it throws.
- Every public method that takes a handle checks `HANDLE_RE` first (`InvalidHandleError`). The handle is opaque, so folder names and Resume commands never show a numeric task id (02 FR-3).
- `prepareMrWorktree(handle, mr)` runs under `task:<handle>`, then `clone:<project>`:
  1. `detail = await mrDetail(gitlab, mr.project, mr.iid)`. If `expectedHeadSha` is given and differs from `detail.sha`, throw `MrHeadMovedError(expected, detail.sha)`.
  2. `git check-ref-format --branch <detail.target_branch>` must pass, and the name must not start with `-` (`InvalidRefError`).
  3. `fetch(['+refs/merge-requests/<iid>/head:refs/friday/tasks/<handle>', '+refs/heads/<target>:refs/remotes/origin/<target>'])`. GitLab keeps `refs/merge-requests/<iid>/head` at the MR's head, fork MRs included.
  4. `headSha = revParse('refs/friday/tasks/<handle>')`. If it differs from `detail.sha`, throw `MrHeadMovedError` (a push landed between the API read and the fetch). The next cycle tries again. `targetSha = revParse('refs/remotes/origin/<target>')`.
  5. Folder `<root>/worktrees/<handle>`:
     - Registered in `git worktree list --porcelain` for this clone: `git -C <path> status --porcelain` must be empty, else `WorktreeDirtyError` (Mike edited it in a resumed session, so it is not overwritten). Then `git -C <path> checkout --detach --force <headSha>`.
     - Present but not registered (a crash, or another clone): `rm -r` it after checking it lies inside `root`, then `worktree prune`, then add.
     - Absent: `git worktree add --detach <path> <headSha>`.
  6. Return the realpath and the values. The worktree's checked-out files are written with symlinks as plain files.
- `prepareScratch(handle)`: `ensureDir(<root>/scratch/<handle>)`. An existing folder is kept as it is. `mac-reader` cannot write, so it stays empty.
- `prepareFor(handle, mr)`: a worktree when `mr` is set, else a scratch folder. This is the `ad-hoc` rule (D-32), and job tasks use it too. Only a configured repo gets a worktree: an `ad-hoc` task on an MR in another project fails with `UnknownRepoError`, and the caller escalates the task with that message.
- `lease(handle)` marks the folder as in use for the run's life, in memory. A second lease on the same handle throws `FolderInUseError`. `release()` is idempotent. Leases do not survive a restart, and at start no run is in progress (02 FR-19 retries go through `prepareFor` again).
- `remove(handle)` runs under `task:<handle>`. A leased handle throws `FolderInUseError`. For a worktree, read `<path>/.git` (`gitdir: <clone>/worktrees/<name>`). If that clone lies inside the clones root, run under its `clone:` lock `git worktree remove --force --force <path>`, then `worktree prune`, then `update-ref -d refs/friday/tasks/<handle>`. Any folder still present afterwards is removed with `fs.rm` after the inside-root check. A scratch folder is removed with `fs.rm`. It returns false when there was nothing to remove.
- `exists(folder)`: true when `folder` lies inside `root` and is a directory. FRI-13 uses it before it builds a Resume command.

### Sweep and retention

`sweep(lookup)` walks `worktrees/` and `scratch/`:
- A name that is not a handle: kept, and reported in `failed` with "not a Friday task folder". Friday never removes what it did not create.
- A leased handle: kept.
- `lookup(handle)` is `undefined`: removed. The store never deletes tasks, so the folder belongs to no task.
- Open task (`closedAt === null`): kept.
- Closed task: removed when `now - closedAt > retentionDays` days, else kept.

Then for each clone in `projects()`, under its lock: `worktree prune`, and `update-ref -d` for each `refs/friday/tasks/<handle>` whose worktree folder is gone, so old MR heads become unreachable and git's auto gc can drop them.

A failure on one folder is logged at `error`, recorded in `failed` with its message, and the sweep goes on to the next folder. This is a deliberate partial failure, not a silent one:
- One stuck folder must not block the cleanup of all others.
- Nothing is lost by waiting: the folder is tried again at the next sweep.
- The report and the error log line name the folder and the reason, so the failure is visible.

A worktree that Mike edited in a resumed session is still removed once its retention ends. It is an engine-owned folder on a detached head, its task has been closed for the whole retention period, and the removal is logged at `warn` with the folder and `git status` output.

Retention is 7 days after the task closes. That matches "Friday Handled It", which shows 7 days by default (04 FR-3) and offers Resume on every row (04 FR-8). An older row whose folder is gone gets a Resume refusal with a reason (FRI-13), not a broken Terminal window.

### Composition (`engine/src/workspace/index.ts`)

```typescript
export interface Workspace { clones: CloneManager; folders: WorkFolders }
export function createWorkspace(opts: {
  settings: () => EngineSettingsFile; tokens: TokenStore; gitlab: GitLabReader; logger?: Logger;
}): Workspace;   // shared KeyedMutex; never sets remoteUrl
```

## Error Handling
All errors extend `WorkspaceError` in `errors.ts`. Nothing is swallowed, except the per-folder sweep failures explained above.
- Repo not in engine settings → `UnknownRepoError` (FRI-4). Path that breaks the rule, overlaps a denied path, or is a symlink → `UnsafeWorkPathError`. Remote not `https:` or `file:` → `UnsafeRemoteError`.
- Git older than 2.32 → `GitTooOldError` from `init()`, with the version found.
- Existing clone that is not bare or has another origin → `CloneMismatchError`, and nothing is deleted.
- Bad handle → `InvalidHandleError`. Bad target branch or refspec → `InvalidRefError`.
- MR head differs from the expected or fetched sha → `MrHeadMovedError(expected, actual)`. The caller requeues the task for the next cycle.
- Edited worktree on refresh → `WorktreeDirtyError` with the `git status` lines. The caller escalates.
- Leased folder on `remove` or a second `lease` → `FolderInUseError`.
- Git failure, timeout or abort → FRI-1's `CommandFailedError`, rethrown. No token is in it, because the token is only in `env`. Missing token → FRI-5's `TokenMissingError`. GitLab read errors (`GitLabNotFoundError` for a deleted MR, `GitLabRateLimitedError`) pass through.

## Unit Test Specifications

`node:test` with `node:assert/strict`. Each test uses `tempRoot()`, so `workRoot()` is `<tmp>/work`. `test/support/git-fixtures.ts` exports `makeRemote(): Promise<{ dir; url(project): string; commit(files: Record<string,string>, opts?: { branch?: string; symlinks?: Record<string,string> }): Promise<string>; setMrHead(iid: number, sha: string): Promise<void> }>`. It creates plain repos under the temp folder with `master`, and `refs/merge-requests/<iid>/head` set by `update-ref`, so no network is used. GitLab reads use FRI-5's `FakeGitLab` with a route for `projects/<p>/merge_requests/<iid>` returning `sha` and `target_branch`. Settings come from FRI-4's `DEFAULT_ENGINE_SETTINGS`. Fixture tokens carry `// gitleaks:allow`.

### Engine git (`workspace-git.test.ts`)

| Case | Setup | Expected |
|---|---|---|
| Environment built from nothing | `process.env.GIT_DIR=/x`, `GIT_SSH_COMMAND=y` set in the test | neither is in `engineGitEnv()`; `GIT_CONFIG_GLOBAL` is `/dev/null` |
| Mike's global config ignored | `HOME` with a `.gitconfig` that sets `alias.status=!touch <tmp>/pwned` and a `filter.evil.smudge` | a checkout of a file with `filter=evil` in `.gitattributes` leaves no `pwned` file |
| Clone config on every command | a recording runner | args start with a `-c` pair for each `CLONE_CONFIG` key |
| Version check | stub returning `git version 2.31.0` | `GitTooOldError` naming 2.31.0 |
| Path rule | `/a b`, `rel`, `/a/../b`, `<home>/.ssh/x`, `<home>`, `<home>/Library/Friday` | the first five throw; the last passes |

### Clones (`workspace-clones.test.ts`)

| Case | Expected |
|---|---|
| First use clones bare | `ensureClone('metarouter/ion')` makes `<root>/metarouter/ion.git`, bare, with every `CLONE_CONFIG` key in its config |
| Unknown repo | `ensureClone('other/repo')` → `UnknownRepoError`; no folder is made |
| Dot segments | a settings repo `metarouter/..` → `UnsafeWorkPathError` |
| Config put back | change `core.hooksPath` in the clone, call `ensureClone` | it is `/dev/null` again |
| Wrong origin | clone whose `remote.origin.url` differs | `CloneMismatchError`; the folder is unchanged |
| Crash leftover | a `ion.git.partial-ab12cd34` folder | removed, and the clone succeeds |
| Token stays out | `https` remote on FRI-5's local HTTP helper, token `glpat-…` in `MemoryTokenStore` | the server sees `Authorization: Basic …`; the git argv, the clone config and every file in the clone lack the token |
| No tags, no submodules | remote with a tag and a `.gitmodules` entry | no tags in the clone; no submodule folder in a worktree |
| Serialized | two `withClone` calls on one project that each record start and end | the second starts after the first ends |
| Bad refspec | `fetch(['+refs/heads/*:refs/friday/x'])`, `fetch(['refs/heads/a:refs/heads/b'])` | `InvalidRefError` |
| Unsupported remote | `remoteUrl` returning `ssh://…` | `UnsafeRemoteError` |

### Work folders (`workspace-work-folders.test.ts`)

| Case | Expected |
|---|---|
| Worktree at the MR head | MR 7's head is a commit on a fork-style ref only | the folder's `HEAD` equals that sha; `git status --porcelain` is empty; `refs/remotes/origin/master` exists; `targetSha` set |
| Symlink checked out as a file | the MR adds `link → ~/.ssh/id_rsa` | `lstat` shows a regular file holding the link text; `git status` is clean |
| Expected head moved | `expectedHeadSha` differs from the API's `sha` | `MrHeadMovedError`; no folder is made |
| Push between read and fetch | the API's `sha` differs from the fetched ref | `MrHeadMovedError` |
| Refresh to a new head | prepare, move MR 7's head, prepare again | same path, new `HEAD` |
| Mike's edit kept | prepare, edit a file, move the head, prepare again | `WorktreeDirtyError`; the edit is still there |
| Stale folder | an unregistered folder at the worktree path | replaced by a valid worktree |
| Bad target branch | `target_branch: '-x'` | `InvalidRefError` |
| Ad-hoc without an MR | `prepareFor(h, null)` | an empty folder under `scratch/` |
| Ad-hoc on an MR | `prepareFor(h, { project: 'metarouter/ion', iid: 7 })` | a worktree folder |
| Ad-hoc on another repo | `prepareFor(h, { project: 'other/repo', iid: 1 })` | `UnknownRepoError` |
| Bad handle | `prepareScratch('1234')`, `'tk_../../x'` | `InvalidHandleError` |
| Profile accepts the path | `buildProfileRules` from FRI-7 with `workDir` set to a prepared worktree | no error |
| Lease | `lease(h)` twice | the second throws `FolderInUseError`; after `release()`, a new lease works |
| Remove refuses a leased folder | `remove(h)` while leased | `FolderInUseError`; the folder remains |
| Remove | `remove(h)` on a worktree | the folder is gone, `worktree list` lacks it, `refs/friday/tasks/<h>` is deleted |
| Exists | a prepared path, a removed path, `/etc` | true, false, false |

### Sweep (`workspace-sweep.test.ts`, fixed `now`)

| Case | Lookup | Expected |
|---|---|---|
| Open task | `{ closedAt: null }` | kept |
| Closed 6 days ago | `closedAt` = now − 6 d | kept |
| Closed 8 days ago | now − 8 d | removed, and its task ref deleted |
| Unknown task | `undefined` | removed |
| Leased | closed 30 days ago, leased | kept |
| Foreign folder | `worktrees/notes` | kept, and reported in `failed` |
| One failure does not stop the rest | the first folder's removal fails (a stubbed `rm`), the second is due | the second is removed; the first is in `failed`; an error line is logged |
| Edited folder past retention | closed 8 days ago, with an edit | removed; a `warn` line names the folder |

### Key scenario: a hostile MR cannot act through the engine's git
Setup: the remote's MR 7 commits a `.gitattributes` with `* filter=lfs diff=evil`, a `.gitmodules` entry, a symlink to `~/.ssh/id_rsa`, and a `.claude/settings.json`. The test `HOME` has a `.gitconfig` that defines `filter.lfs.smudge` and `diff.evil.textconv` as commands that create a marker file.
Action: `prepareMrWorktree(h, { project: 'metarouter/ion', iid: 7 })`.
Expected: the worktree exists at the head, no marker file exists, the symlink is a plain file, and no submodule was fetched. The `.claude/` folder is present as data: FRI-10's `--setting-sources ""` keeps it from applying (03 FR-8).

## Notes
- Commit and MR title type: `feat`. Suggested title: `feat(engine): add engine-owned clones and per-task review worktrees`.
- Build check: from `engine/`, `npm run check`.
- No existing mechanism covers this. The POC used Mike's own clones (`config.ts:46-52`), which Friday must stay out of.
- Disk use: each Ion worktree is a full checkout. With 7-day retention and a few reviews a day, expect tens of worktrees. They share one object store per repo, so only the checked-out files are repeated.
- A full clone, not a partial one (`--filter=blob:none`), because an agent's `git show` or `git blame` on a missing blob would try to fetch it with no credentials and fail.
- The persisted clone config also covers Mike's own commands in a resumed session and the agent's read-only git: no hooks run there either.

## Cross-plan notes
- FRI-1 (deviation): `workRoot()` is the first engine-owned folder outside `appSupportDir()`, because FRI-7's path rule and 03 FR-5 both exclude `~/Library/Application Support/Friday`. It still goes in `paths.ts` and follows `FRIDAY_ROOT`.
- FRI-4 (followed): `repoFor`, `EngineSettingsFile`, `UnknownRepoError`. Its project pattern accepts `.` and `..` segments. FRI-9 refuses them itself. FRI-4 could tighten the pattern later, which would not change this plan.
- FRI-5 (followed, as the cross-plan note asks): the engine's git is authenticated only through `gitHttpAuthEnv` in `env`. Uses `mrDetail` through a `GitLabReader`.
- FRI-7 (followed, as the cross-plan note asks): every folder passes `WORK_PATH_RE` and does not overlap a denied path. `core.symlinks=false` means a checkout never creates a symlink, so FRI-29's symlink probe must plant the link in the worktree after `prepareMrWorktree`, not in the MR.
- FRI-3, FRI-6: not imported. `TaskLookup` is FRI-3's `tasks.find(handle)` mapped to `{ closedAt: task.closed_at }`. `MrTarget` is FRI-6's `MrRef`, so callers pass `parseMrRef(task.ref)`.
- Ask: to FRI-10: `lease(handle)` before the run and `release()` after it ends. Get the folder from `prepareFor(handle, parseMrRef(task.ref))`. Use `folder.path` as the run's cwd, FRI-7's `workDir` and the run record's `folder`. Put run snapshots under `workRoot()`, not `appSupportDir()`. Consider adding `GIT_CONFIG_GLOBAL=/dev/null` and `GIT_CONFIG_NOSYSTEM=1` to the agent's env, so its read-only git also ignores Mike's diff drivers.
- Ask: to FRI-11: call `workspace.folders.init()` at engine start, and `sweep(lookup)` at start and then hourly.
- Ask: to FRI-12: treat `MrHeadMovedError` as "requeue as `new`", and `WorktreeDirtyError`, `UnknownRepoError` and `CloneMismatchError` as "escalate with the message".
- Ask: to FRI-13: before building a Resume command, check `folders.exists(run.folder)`. When it is false, answer `not_allowed` with "This run's folder was removed 7 days after the task closed."
- Ask: to FRI-18: do all clone work in `clones.withClone(project, …)`. Fetch the bundle with `git(['fetch', <bundle>, '<branch>:refs/friday/bundles/<handle>'], { config: { 'protocol.file.allow': 'always' } })`, and push with `auth: true`. Do not change `CLONE_CONFIG`.
- Ask: to FRI-20: take `head_sha` for posting from `WorktreeFolder.headSha`. Check `last_reviewed_sha` with `hasCommit` before diffing from it, because a force push can make it unreachable.
- Settled (D-37): a closed task's work folder is kept 7 days for Resume (04 FR-6 and FR-8 amended), so Resume works for everything "Friday Handled It" shows by default.

## Code Comment Guidelines
Avoid comments in code. Details around why code was written or what it does belong in the git commit, not in the source files. Comments which are absolutely vital (security warnings, "do not edit" notes, a `gitleaks:allow` suppression marker on a fixture value) may be included in the source files. So-called 'step comments', i.e. '// initialize connection', '// provide user name', etc. should never be placed in source files. Never reference a spec, plan, or decision-record ID in a code comment, such as '// per AC-3' or '// see D-10'. The ID means nothing to a reader without that document open, and that context belongs in the plan or the git commit, not the source file. This rule applies equally to test names and descriptions (`it('...')`, `describe('...')`). Name the behavior under test, never the criterion or plan ID.

## Revision 2026-12-13

- D-37: Mike confirmed the 7-day retention of a closed task's work folder for Resume (04 FR-6 and FR-8 amended). The open-question note is now a settled note. No design change.
