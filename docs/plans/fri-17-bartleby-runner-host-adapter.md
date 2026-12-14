# Implementation Plan: FRI-17 — Bartleby runner and host adapter

## Executive Summary
This plan lets Friday run an agent on Bartleby, the Ubuntu machine where build work happens as the restricted user `quickwin`. The engine on the Mac copies the job's files and the run's rulebook to a folder on Bartleby that `quickwin` can read but not change. It then asks a small runner program, owned by Mike's user, to make a fresh clone of the MR's branch, clear out anything an earlier run left behind, and start Claude with the same locked-down flags the Mac uses. The engine reads Claude's live output over SSH, so a Bartleby run is recorded exactly like a Mac run. When Bartleby does not answer, its tasks wait with the note "Waiting for Bartleby", and after 24 hours they go to Mike.

## Spec Context
03 FR-15 (runner over SSH, `sudo -u quickwin`, script files, no stdin), FR-8 (only the profile applies; `quickwin`'s user settings removed), FR-19 (Resume on Bartleby), FR-20 (waiting and the 24-hour escalation), 06 FR-16 (the job copy in a `mike`-owned, `quickwin`-read-only folder), D-12, D-33 (a fresh clone per task, leftover `quickwin` processes ended before and after each run), D-38 (Bartleby runs one task at a time, with no editable limit), D-39 (Bartleby runs wait while Mike has a Bartleby Resume session open), D-40 (`quickwin`'s home folder persists between runs). FRI-12's queue calls this item's `HostLauncher`. FRI-18 reads the outbox and bundle through this item's transport.

Catalog item: FRI-17 — Bartleby runner and host adapter
Specification section: 03 FR-2, FR-8, FR-15, FR-19, FR-20; 06 FR-16; 02 FR-6, FR-10, FR-15, FR-18; D-12, D-33, D-38, D-39, D-40
Acceptance criteria addressed: 03 AC-1 (Bartleby), 03 AC-3 (rules applied on Bartleby; live probe in FRI-29), 06 AC-6 (Bartleby: job plugin passed and checked at init; live probe in FRI-29)

Constraints observed:
- 01 DO-NOT-4: arguments come only from FRI-10's `buildClaudeArgs` (`--permission-mode dontAsk`). The runner also refuses to start `claude` unless the argv holds `--permission-mode dontAsk`, `--setting-sources ""` and `--strict-mcp-config`.
- 01 DO-NOT-5: the environment comes from FRI-10's `buildAgentEnv({ host: 'bartleby' })` and passes `assertNoServiceToken` on the Mac. The runner adds only `CLAUDE_CODE_OAUTH_TOKEN`, read from `WORKER_CLAUDE_TOKEN_FILE`, never from an argument or a file the engine sends. Bartleby holds no GitLab write credential (D-29).
- 01 DO-NOT-1 to DO-NOT-3: no GitLab write here. The merge guard is attached through FRI-7's settings file.
- 01 DO-NOT-6: no secret in the repo; fixtures use `gitleaks:allow`.
- 01 DO-NOT-8: nothing is installed on the Mac outside Friday's folders. On Bartleby, only `quickwin`'s own `~/.claude` files are removed.
- 06 DO-NOT-1, DO-NOT-2: the profile and command lines come from `jobDefinition(key).hosts.bartleby`. The store gets only handled markers (waiting state, kept clones), no job settings.
- 01 DO-NOT-7, 04 DO-NOT-1, DO-NOT-2: not touched.

## Dependencies
- Blocked by: FRI-12 (`HostLauncher`, `HostRunRequest`, `classifyStartError`, `startEngine` launchers), FRI-16 (`layout.ts`, provisioned folders, `BARTLEBY_NODE`, `BARTLEBY_CLAUDE`, `BARTLEBY_GIT_CONFIG`, `BARTLEBY_AGENT_PATH`).
- Uses: FRI-1 (`startProcess`, `runCommandOk`, `CommandFailedError`, `Logger`, `tempRoot`), FRI-3 (`Store`, `runs.start/setSession`, `tasks.find/appendNote/escalate`, `handled.get/mark`), FRI-4 (`jobDefinition`, `renderPrompt`, `repoFor`, `resolvedCheckout`, engine settings), FRI-5 (`mrDetail`, `GitLabReader`), FRI-7 (`renderRunFiles`, `validateRunFiles`), FRI-9 (`MrHeadMovedError`, `RESUME_RETENTION_DAYS`), FRI-10 (`buildClaudeArgs`, `buildAgentEnv`, `assertNoServiceToken`, `snapshotJob`, `removeSnapshot`, `promptValues`, `StreamParser`, `checkInit`, `decideOutcome`, `applyOutcome`, `RunReport`, `StopReason`, `DEFAULT_RUN_TIMEOUT_MS`, `snapshotsRoot`, `runFilesRoot`), FRI-11 (`Clock`, `repeat`), FRI-13 (`BartlebyResumeTarget`, `ApiDeps.bartlebyFolderExists`, `RESUME_MARKER_ENV`). FRI-12's `BARTLEBY_RUN_LIMIT = 1` (D-38).
- Blocks: FRI-18 (implements `HandbackProcessor`, reads files through `BartlebyRemoteApi.readFile`).
- POC: `src/qw.ts:20` (`shq`, not needed: no remote shell strings are built), `:25-29` (`remote()`: kept `BatchMode=yes` and `ConnectTimeout=10`; dropped `bash -l -c` and stdin input), `:31-33` (`bartlebyOnline` → `ping`), `:289-293` (shared clone with `git clean`, replaced by a fresh clone per task, D-33), `src/config.ts:64-65` (defaults `bartleby.local`, `quickwin`).

## File Changes

### New Files
- `engine/src/bartleby/protocol.ts`: wire constants and types shared by both sides. No imports.
- `engine/src/bartleby/runner.ts`: the Bartleby-side program. Imports only `node:` built-ins, `./layout.js` and `./protocol.js`.
- `bartleby/bin/friday-runner`: `exec /srv/quickwin/toolchains/node-22.23.4/bin/node /srv/quickwin/bin/runner/runner.js worker "$@"` (run as `quickwin`).
- `bartleby/bin/friday-stage`: the same with `owner` (run as `mike`).
- `engine/src/bartleby/remote.ts`: `BartlebyRemote` (SSH and SFTP transport), `BartlebyRemoteApi`.
- `engine/src/bartleby/launcher.ts`: `BartlebyRunLauncher`, `BARTLEBY_REPORTING`.
- `engine/src/bartleby/host.ts`: `BartlebyHost implements HostLauncher`.
- `engine/src/bartleby/clones.ts`: `BartlebyCloneKeeper`.
- `engine/src/bartleby/handback.ts`: `HandbackProcessor`, `NO_HANDBACK`.
- `engine/src/bartleby/errors.ts` (including `BranchMovedError(expected, actual)`: "The branch moved from <short expected> to <short actual> after Friday planned this task, so Friday did not start it.", not transient; and `BartlebyResumeOpenError`, transient), `engine/src/bartleby/index.ts`.
- `engine/test/support/fake-bartleby.ts`: `FakeBartlebyRemote`.
- Tests: `engine/test/bartleby-runner.test.ts`, `bartleby-remote.test.ts`, `bartleby-launcher.test.ts`, `bartleby-host.test.ts`, `bartleby-clones.test.ts`, `bartleby-imports.test.ts`.

### Modified Files
- `engine/src/settings/engine-settings.ts`: optional key `bartleby: { ssh_host: string }`, default `{ ssh_host: 'bartleby.local' }`, `ssh_host` must match `^[A-Za-z0-9._-]+$`. Hand-edited only, not in the FRI-2 contract.
- `engine/src/queue/start-errors.ts`: `BartlebyUnreachableError`, `BartlebyResumeOpenError` and `BartlebyRunnerError` with `transient: true` classify as `transient`. Every other Bartleby error escalates (the existing default).
- `engine/src/runs/init-check.ts`: `InitExpectation.resolveCwd?: (p: string) => string`, default `fs.realpathSync`. Bartleby passes identity, because the path is on another machine.
- `engine/src/permissions/run-settings.ts`: `validateRunFiles(dir, expected, opts?: { readDir?: string; isExecutable?: (p: string) => boolean })`. `readDir` is where the files are read (the local stage), while `dir` stays the path they run from. Defaults keep today's behavior.
- `engine/src/engine.ts`: composition (below).
- `bartleby/provision.sh`, `bartleby/provision-remote.sh`: stage `runner/runner.js`, `runner/layout.js`, `runner/protocol.js` and `runner/package.json` (`{"type":"module"}`) beside `audit/`, installed to `/srv/quickwin/bin/runner/` with the same modes.
- Tests: `engine-settings.test.ts`, `queue-start-errors` cases in `queue.test.ts`, `runs-init-check.test.ts`, `run-settings.test.ts`, `engine-start.test.ts`, `bartleby-layout.test.ts` (literals in the two new wrappers).

## Implementation Details

### Protocol (`engine/src/bartleby/protocol.ts`)

```typescript
export const RUNNER_PROTOCOL = 1;
export const RUN_KEY_RE = /^tk_[A-Za-z0-9_-]{1,64}-\d{14}-[0-9a-f]{4}$/;   // FRI-10's runKey
export const HANDLE_RE = /^tk_[A-Za-z0-9_-]{1,64}$/;
export const OUTBOX_PATH = '.friday/outbox.json';
export const BUNDLE_PATH = '.friday/handback.bundle';
export const OUTBOX_MAX_BYTES = 1 << 20;
export const BUNDLE_MAX_BYTES = 512 << 20;
export const RUNNER_EXIT = { usage: 64, badConfig: 65, cloneFailed: 73, branchMissing: 74, sweepFailed: 75, resumeOpen: 76, tokenMissing: 77, notFound: 78 } as const;
export const RESUME_MARKER = 'FRIDAY_RESUME';                // must equal FRI-13's RESUME_MARKER_ENV
export interface RunnerConfig {
  protocol: 1; runKey: string; handle: string; workDir: string; tmpDir: string;
  clone: { url: string; branch: string } | null;   // null: an empty scratch folder (ad-hoc without an MR)
  ionEnv: boolean;
  argv: string[];                                  // claude's arguments
  env: Record<string, string>;                     // without the Claude login
}
export interface RemoteFileInfo { kind: 'file' | 'symlink' | 'other'; size: number }
export interface HandbackFiles { outbox: RemoteFileInfo | null; bundle: RemoteFileInfo | null }
export interface OutboxFile {
  version: 1;
  actions: Record<string, unknown>[];              // FRI-6 raw requests: action, ref, fields
  finish?: { status: 'done-auto' | 'needs feedback'; notes: string };
}
```

`OutboxFile` is the shape the prompt asks for. FRI-18 owns its validation and meaning.

Bartleby paths per run: `workDir = /srv/quickwin/work/<handle>`, `tmpDir = /srv/quickwin/work/<handle>.tmp`, run files at `/srv/quickwin/runs/<runKey>/{job/, settings/, prompt.md, run.json}`. All pass FRI-7's path rule.

### Runner (`engine/src/bartleby/runner.ts`)

```typescript
export interface RunnerSys {
  layout: typeof BARTLEBY_LAYOUT; uid: number; pid: number;
  procs(): { pid: number; ppid: number; uid: number }[];   // real: /proc/<pid>/status
  environ(pid: number): string[] | null;                   // real: /proc/<pid>/environ split on NUL; null when unreadable or gone
  kill(pid: number, sig: NodeJS.Signals): void;
  spawn(cmd: string, args: string[], o: { cwd: string; env: Record<string, string>; stdinFile?: string; timeoutMs?: number }): Promise<{ code: number; stderr: string }>;
  stdout: NodeJS.WritableStream;
}
export async function main(argv: string[], sys?: RunnerSys): Promise<number>;
export function resumeSessions(sys: RunnerSys): { pid: number; handle: string }[];
export function sweepProcesses(sys: RunnerSys, o: { spareResume: boolean }): { ended: number };   // throws SweepError, ResumeOpenError
```

Role check: `argv[0]` is `owner` or `worker`. `owner` requires the uid of `mike`, `worker` the uid of `quickwin` (from `id -u <name>` at start). Any other subcommand, extra argument, or an argument failing `RUN_KEY_RE`/`HANDLE_RE` exits 64.

`owner` subcommands (as `mike`):
- `ping`: prints `{"protocol":1,"node":true|false}` (node = `BARTLEBY_NODE` is executable).
- `seal <runKey>`: `lstat`-walks `runs/<runKey>`. Any symlink or non-regular entry exits 65. Sets group `quickwin`, folders `0750`, files `0640`. Prints `{"files":{"<rel>":"<sha256>"},"node":true}`.
- `remove <runKey>`; `sweep`: removes every `runs/<name>` matching `RUN_KEY_RE`.

`worker` subcommands (as `quickwin`), each reading `run.json` only after checking that it and its folder are owned by `mike`, not writable by `quickwin` and not symlinks (else 65):
- `prepare <runKey>`:
 1. `sweepProcesses(sys, { spareResume: false })` (D-33). An open Resume session exits 76 before any signal is sent (D-39); any other failure exits 75.
 2. Remove `quickwin`'s user settings (03 FR-8): `~/.claude/settings.json`, `settings.local.json`, `CLAUDE.md`, and the folders `skills`, `agents`, `commands`, `hooks`, `plugins` under `~/.claude`. `--setting-sources ""` already ignores them; removal is the spec's second layer.
 3. Check the config: `workDir === work/<handle>`, `tmpDir === work/<handle>.tmp`, `url` matches `^https://gitlab\.com/[\w.-]+(/[\w.-]+)+\.git$`, `branch` matches `^[A-Za-z0-9._/-]+$` and does not start with `-`. Else 65.
 4. `rm -rf` both folders (they hold only `quickwin` files), so every run starts from a fresh clone.
 5. With `clone`: `git clone --no-tags --branch <branch> -- <url> <workDir>`, env `{ HOME, PATH: BARTLEBY_AGENT_PATH, GIT_CONFIG_GLOBAL: BARTLEBY_GIT_CONFIG, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' }`, timeout 30 min. Stderr naming a missing remote branch exits 74; any other failure 73. Without `clone`: `mkdir` the folder.
 6. With `ionEnv`: copy each `ION_ENV_FILES` entry from `ION_ENV_DIR`, mode `0600`.
 7. `mkdir` `.friday` and `tmpDir`; append `/.friday/` to `.git/info/exclude`.
 8. Print `{"head":"<git rev-parse HEAD>"|null}`.
- `run <runKey>`: repeats step 2, refuses an argv missing the three flags (65), reads the token file (missing or empty: 77), then spawns `BARTLEBY_CLAUDE` with `argv`, cwd `workDir`, env `{ ...config.env, CLAUDE_CODE_OAUTH_TOKEN }`, stdin from `prompt.md`, stdout and stderr inherited. SIGTERM and SIGHUP are forwarded to the child's group. Exits with the child's code.
- `sessions`: prints `{"resume":["<handle>", ...]}` from `resumeSessions` (D-39).
- `stop`: `sweepProcesses(sys, { spareResume: true })`. `finish <runKey>`: `sweepProcesses(sys, { spareResume: false })` (exit 76 when a Resume session is open, 75 on any other failure), then prints `HandbackFiles` for `OUTBOX_PATH` and `BUNDLE_PATH` from `lstat` (no following).
- `read <handle> outbox|bundle`: opens with `O_NOFOLLOW`, requires a regular file under the size cap (else 65, or 78 when missing), and streams it to stdout.
- `list-clones`: prints the `HANDLE_RE` names in `work/`. `remove-clone <handle>`: removes `work/<handle>` and `work/<handle>.tmp`.

`sweepProcesses`: every process whose uid is `quickwin`, except this process and its ancestors, gets `SIGSTOP`, then `SIGKILL`; repeat until none remain, at most 10 rounds with 200 ms waits. Freezing first stops a process from forking a replacement. Survivors throw `SweepError("<n> quickwin processes did not end")`. Bartleby runs one task at a time (D-38, see Host), so no live run is hit.

Resume sessions (D-39). FRI-13's Bartleby Resume command `exec`s `claude` with `FRIDAY_RESUME=<handle>` in its environment for the session's whole life. `resumeSessions` returns every `quickwin` process (except this process and its ancestors) whose `environ` holds an entry `FRIDAY_RESUME=<v>` with `v` matching `HANDLE_RE`. Only `quickwin` can read these `environ` files, which is why detection is a `worker` subcommand. A process whose `environ` cannot be read counts as having no marker, so it is swept; that is the safe direction. `sweepProcesses`:
- `spareResume: false` (`prepare`, `finish`): when `resumeSessions` is not empty, throw `ResumeOpenError` before sending any signal. The between-run sweep never runs while a session is open.
- `spareResume: true` (`stop`, which must end the live run): skip each marker process and its descendants; sweep the rest as above.

Residual risk: a leftover agent process could set `FRIDAY_RESUME` itself to pass as a Resume session. It would then hold Bartleby runs, and survive a `stop`. `ready()` treats it like a real session, so after 24 hours the waiting tasks escalate to Mike (03 FR-20), who can end it. A `finish` that meets it refuses, and the run's results are not used.

### Remote transport (`engine/src/bartleby/remote.ts`)

```typescript
export interface BartlebyRemoteApi {
  ping(signal?: AbortSignal): Promise<{ protocol: number; node: boolean }>;
  upload(stageDir: string, runKey: string, signal?: AbortSignal): Promise<void>;
  seal(runKey: string): Promise<{ files: Record<string, string>; node: boolean }>;
  prepare(runKey: string, signal?: AbortSignal): Promise<{ head: string | null }>;
  startRun(runKey: string, o: { timeoutMs: number; onStdoutLine: (l: string) => void; onStderrLine: (l: string) => void }): RunningProcess;
  stopAll(): Promise<void>;
  resumeSessions(signal?: AbortSignal): Promise<string[]>;   // worker `sessions`; handles of open Resume sessions
  finish(runKey: string): Promise<HandbackFiles>;
  readFile(handle: string, which: 'outbox' | 'bundle', dest: string): Promise<void>;
  listClones(): Promise<string[]>;
  removeClone(handle: string): Promise<void>;
  removeRunFiles(runKey: string): Promise<void>;
  sweepRunFiles(): Promise<void>;
}
export class BartlebyRemote implements BartlebyRemoteApi {
  constructor(o: { host: () => string; log: Logger; sshBin?: string; sftpBin?: string });
}
export const SSH_OPTS = ['-n', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=4'];
```

- Owner calls: `ssh <SSH_OPTS> <host> /srv/quickwin/bin/friday-stage <sub> <arg>`. Worker calls: `ssh <SSH_OPTS> <host> sudo -n -u quickwin -H /srv/quickwin/bin/friday-runner <sub> <arg>`. No `bash -l` (FRI-16 ask). Every remote word must match `^[A-Za-z0-9_./:=@+-]+$` (checked before spawning), because ssh joins words for the remote shell. `-n` gives every remote command no stdin (03 FR-15).
- `upload` uses `sftp -b <batch> -o BatchMode=yes -o ConnectTimeout=10 <host>`. The batch file (local, in the stage parent) holds `mkdir /srv/quickwin/runs/<runKey>`, `cd` there, `lcd <stageDir>`, `put -r job`, `put -r settings`, `put prompt.md`, `put run.json`. SFTP runs no remote command, so no script and no stdin reach a shell.
- Exit 255 from ssh, or a connect timeout, throws `BartlebyUnreachableError`. A runner exit throws `BartlebyRunnerError(sub, code, stderrTail)` with `transient = code === 73`. Exit 76 throws `BartlebyResumeOpenError` (transient): "Mike has a Bartleby Resume session open, so Friday is waiting." A protocol mismatch in `ping` throws `BartlebyRunnerError` "Bartleby's runner is out of date. Run bartleby/provision.sh."
- Timeouts: 60 s for owner calls, `sessions` and `finish`, 30 min for `prepare`, 10 min for `readFile`.

### Launcher (`engine/src/bartleby/launcher.ts`)

```typescript
export interface BartlebyLauncherDeps {
  store: Store; remote: BartlebyRemoteApi; gitlab: GitLabReader; handback: HandbackProcessor;
  settings: () => EngineSettingsFile; log: Logger; now?: () => Date; timeoutMs?: number;
}
export class BartlebyRunLauncher {
  constructor(d: BartlebyLauncherDeps);
  run(req: HostRunRequest): Promise<RunReport | null>;
}
export const BARTLEBY_REPORTING: string;
```

Phase A (no run record; errors rethrown to FRI-12, except an abort):
1. `jobDefinition(task.job).hosts.bartleby` must exist (`HostNotAllowedError`). `values = promptValues(task)`, `mr = parseMrRef(task.ref)`.
2. `branch = values.source_branch ?? (mr ? (await mrDetail(gitlab, mr.project, mr.iid)).source_branch : null)`. With an MR, `repoFor(settings(), mr.project)` must succeed (`UnknownRepoError`).
2a. Moved-branch check, before the snapshot. When the task has an MR ref and an expected sha (`expected = values.head_sha ?? values.last_seen_sha`), compare `expected` with the `sha` from `mrDetail` (the same call as step 2; make it here when step 2 did not need it). On a mismatch, throw `BranchMovedError(expected, sha)` when `task.parent_handle !== null`, and FRI-9's `MrHeadMovedError` otherwise. This avoids a clone that is bound to fail.
3. `runKey` as FRI-10. `snap = await snapshotJob(job, resolvedCheckout(settings()), snapshotsRoot()/<runKey>)`.
4. Stage under `runFilesRoot()/<runKey>/stage`: `job/` (copy of `snap.dir`), and `settings/` from `renderRunFiles(input, '/srv/quickwin/runs/<runKey>/settings', { nodePath: BARTLEBY_NODE })` where `input = { profile, commandLines, workDir, readRoots: [<remote>/job], values: { ...values, task_ref, job_dir: <remote>/job, project, mr_iid }, home: BARTLEBY_LAYOUT.workerHome, defaultBranch, ionResyncScript: project === 'metarouter/ion' ? ION_RESYNC_SCRIPT : undefined }`. Then `validateRunFiles(remoteSettingsDir, files, { readDir: <stage>/settings, isExecutable: p => p === BARTLEBY_NODE })`.
5. `prompt.md` = `renderPrompt({ job, taskName, taskRef, mode, jobDir: '<remote>/job', values }) + '\n\n' + BARTLEBY_REPORTING`, where `<remote>` is `/srv/quickwin/runs/<runKey>`. `job_dir` is not added to `values`; it is a common placeholder filled from `PromptInput.jobDir`, and passing it in `values` would throw `PlaceholderConflictError`. Step 4's `renderRunFiles` values keep `job_dir: <remote>/job`.
6. `env = { ...buildAgentEnv({ host: 'bartleby', home: workerHome, user: 'quickwin', path: BARTLEBY_AGENT_PATH, tmpdir: tmpDir }), GIT_CONFIG_GLOBAL: BARTLEBY_GIT_CONFIG }`, then `assertNoServiceToken(env)`. `argv = buildClaudeArgs({ settingsPath, mcpConfigPath: null, pluginDirs: [<remote>/job], model, budgetUsd, sessionName })`. Write `run.json`.
7. `remote.upload`, then `sealed = remote.seal(runKey)`. Every staged file's sha256 must equal `sealed.files`, with no extra or missing file, and `sealed.node` true. Otherwise throw `RunFilesMismatchError` naming the files (FRI-7's "validate after copying").
8. `{ head } = remote.prepare(runKey, signal)`. When `expected` is set and differs from `head`, apply step 2a's rule: `BranchMovedError` for a child task, `MrHeadMovedError` otherwise.
9. If `signal` aborted at any point here: on `'stop'` escalate the task with "Stopped by Mike."; return null for every reason. No run record exists, so FRI-12's null branch does nothing more.

Phase B (run record; errors caught):
10. `run = runs.start({ task, host: 'bartleby', folder: workDir, job_commit: snap.commit, job_folder_dirty: snap.dirty, is_retry })`, and `handled.mark(task.job, 'bartleby-clone:' + handle, workDir)`.
11. `proc = remote.startRun(runKey, { timeoutMs, onStdoutLine: parser.push, onStderrLine: keepTail(20) })`. `onInit`: `runs.setSession`, then `checkInit(init, { plugins: [{ name: jobPluginName(key), skills: snap.skills }], mcpServers: [], cwd: workDir, resolveCwd: p => p })`; problems → `remote.stopAll()` and `proc.stop()`.
12. On `signal` abort: `remote.stopAll()` (remote stop: the runner's sweep ends `claude`), then `proc.stop()`. `stopReason` as FRI-10.
13. `'shutdown'`: return null, run left open (FRI-10 semantics; the next `prepare` sweeps the old run).
14. `files = await remote.finish(runKey)`. A `BartlebyRunnerError` with code 75 sets `sweepFailed`; a `BartlebyResumeOpenError` sets `sweepFailed` with the Resume note (Error Handling).
15. `reported`: when `stopReason` is null, init passed and `!sweepFailed`, `reported = (await handback.process(ctx)).reported`; a thrown error appends "Friday could not read the run's results: <message>" to the task and counts as not reported. Otherwise false.
16. `decideOutcome({ exec, summary, reported, initProblems, stopReason, budgetUsd, timeoutMs, stderrTail })`. When `sweepFailed`, use `{ outcome: 'failed', taskAction: 'escalate', taskNote: "Friday could not end every process the run left on Bartleby, so it did not use the run's results." }`. Then `applyOutcome`, return the report.

`finally`: `remote.removeRunFiles(runKey)` (warn on failure; `sweepRunFiles` catches leftovers), remove the local stage and `removeSnapshot`.

`BARTLEBY_REPORTING`:

> How to finish: this machine has no Friday tools. Before you exit, write `.friday/outbox.json` in the repository root: one JSON object `{"version": 1, "actions": [...], "finish": {"status": "done-auto" or "needs feedback", "notes": "..."}}`. Each action is one outward action request with `action`, `ref` and that action's fields. To hand back commits, commit them and write a git bundle to `.friday/handback.bundle`. Never push. Friday reads these files after you exit and checks every request. If the file is missing or invalid, Friday hands the task to Mike.

### Handback seam (`engine/src/bartleby/handback.ts`)

```typescript
export interface HandbackContext {
  task: TaskRecord; job: JobFile; runId: number; runKey: string; folder: string;
  cloneHead: string | null; files: HandbackFiles; remote: Pick<BartlebyRemoteApi, 'readFile'>; log: Logger;
}
export interface HandbackProcessor { process(ctx: HandbackContext): Promise<{ reported: boolean }> }   // reported: the task status is already set
export const NO_HANDBACK: HandbackProcessor;   // { reported: false }
```

Until FRI-18, every Bartleby run ends "The run ended without a report." That is loud, and no job creates a Bartleby task before FRI-21 and FRI-22.

### Host (`engine/src/bartleby/host.ts`)

```typescript
export const READY_TTL_MS = 60_000;
export const WAIT_LIMIT_MS = 24 * 60 * 60_000;
export const WAITING_NOTE = 'Waiting for Bartleby';
export const WAIT_EXPIRED_NOTE = 'Bartleby has not answered for 24 hours, so Friday stopped waiting.';
export const RESUME_WAIT_EXPIRED_NOTE = 'Your Bartleby Resume session has been open for 24 hours, so Friday stopped waiting. Close it to let Bartleby runs start.';
export class BartlebyHost implements HostLauncher {
  readonly host = 'bartleby';
  constructor(d: { launcher: BartlebyRunLauncher; remote: BartlebyRemoteApi; store: Store; clock: Clock; log: Logger });
  ready(waiting: readonly TaskRecord[]): Promise<string | null>;
  run(req: HostRunRequest): Promise<RunReport | null>;
  activeHandles(): string[];
  reachable(): Promise<boolean>;   // cached ping, shared with the clone keeper
}
```

- `ready`: the cached `ping` (refreshed after `READY_TTL_MS`, FRI-12's request). On the first good ping after start, `remote.sweepRunFiles()`.
 - Not ready: for each waiting task, marker `bartleby-wait:<handle>`. Unset or null → `appendNote(WAITING_NOTE)` and mark it with `now`. Older than 24 h → `escalate(RESUME_WAIT_EXPIRED_NOTE)` when the current not-ready reason is the Resume session, `escalate(WAIT_EXPIRED_NOTE)` otherwise, and mark it null. Return the reason, such as "Bartleby did not answer over SSH." (03 FR-20). The queue retries every pump, and the ping every minute.
 - Ready: mark every set waiting marker null, so a later outage starts a new 24 hours. Return null.
- `ready` also checks for Resume sessions (D-39): after a good ping, `remote.resumeSessions()`, cached with the ping for `READY_TTL_MS`. When it returns any handle, Bartleby is not ready, with the reason "Mike has a Bartleby Resume session open." The waiting tasks get the same `WAITING_NOTE` and the same `bartleby-wait:<handle>` markers, so the 24-hour escalation applies unchanged. A `sessions` call that fails with `BartlebyUnreachableError` is the unreachable case; any other error is logged and treated as not ready with "Friday could not check Bartleby for an open Resume session: <message>", so a check that fails never lets the sweep run over a session.
- `run`: Bartleby runs one task at a time (D-38). FRI-12's queue already passes the fixed `BARTLEBY_RUN_LIMIT = 1`, and there is no setting. The host keeps a single-slot lock as a second guard, because D-33's process sweep ends every `quickwin` process, so a second run in parallel would be killed. The lock wait honors `signal`; then `launcher.run(req)`. A `BartlebyResumeOpenError` from `prepare` (a session opened between `ready` and the run) is transient, so FRI-12 defers the task, and the next `ready()` shows the wait.

### Clone retention (`engine/src/bartleby/clones.ts`)

```typescript
export const CLONE_SWEEP_MS = 60 * 60_000;
export class BartlebyCloneKeeper {
  constructor(d: { remote: BartlebyRemoteApi; host: BartlebyHost; store: Store; clock: Clock; log: Logger });
  sweep(): Promise<void>;
  folderExists(folder: string): Promise<boolean>;   // FRI-13's bartlebyFolderExists, no SSH
}
```

- `sweep` (hourly, when `host.reachable()`): for each `listClones()` handle that is not active and has no open Resume session (`remote.resumeSessions()`), remove it when its task is missing or closed more than `RESUME_RETENTION_DAYS` days ago, then mark `bartleby-clone:<handle>` null. A marker whose clone is not listed is also set to null.
- `folderExists(folder)`: `folder` must be `work/<handle>`; true when the task's `bartleby-clone:<handle>` marker equals `folder`.

### Composition (`engine/src/engine.ts`)
After FRI-12's step 3: `remote = new BartlebyRemote({ host: () => settings.current().bartleby.ssh_host, log })`, `launcher = new BartlebyRunLauncher({ store, remote, gitlab: gitlab.reader(), handback: opts.handback ?? NO_HANDBACK, settings: () => settings.current(), log })`, `bartleby = new BartlebyHost(...)`, `keeper = new BartlebyCloneKeeper(...)`. The default launchers become `{ mac, bartleby }`. `repeat(clock, CLONE_SWEEP_MS, () => keeper.sweep(), stopSignal)`. FRI-13's `EngineOptions.api` default gets `bartleby: { sshHost: <ssh_host at start>, user: BARTLEBY_USERS.worker }` and `bartlebyFolderExists: p => keeper.folderExists(p)`. `EngineOptions` gains `bartlebyRemote?` and `handback?` (FRI-18) for tests and composition.

## Error Handling
- SSH does not answer → `BartlebyUnreachableError`: in `ready`, the waiting rule; in `run`, deferred (transient) by FRI-12.
- Clone failure (73) → transient. Branch missing (74), bad config (65), token missing (77), sweep failure before the run (75), `RunFilesMismatchError`, `UnknownRepoError` → escalated by FRI-12 with the message.
- Init check fails → remote stop, `failed`, escalation naming each problem (FRI-10).
- Sweep fails after the run → the handback is skipped and the task escalates.
- Resume session open (D-39): in `ready`, the waiting rule; from `prepare` (exit 76), `BartlebyResumeOpenError`, transient; from `finish` (exit 76), treated as `sweepFailed` with the note "Mike opened a Bartleby Resume session during the run, so Friday did not clean up after the run or use its results."
- Branch moved: a child task → `BranchMovedError`, not transient, so FRI-12 escalates it at once with its message; a top-level task → `MrHeadMovedError` (FRI-12's head-moved deferral).
- `removeRunFiles` fails → `warn`; `sweepRunFiles` removes it at the next start. This silent continue is deliberate:
 - the run's outcome is already recorded, and failing it would hide the real result;
 - the files are `mike`-owned and read-only to `quickwin`, so a leftover cannot be used against a later run;
 - the next start removes them.

## Unit Test Specifications
`node:test` with `tempRoot()`. Test names describe behavior.

### Runner (`bartleby-runner.test.ts`), `main` with a temp `layout`, fake `procs`/`kill`, and a `spawn` that runs FRI-10's `fakeClaude`
| Case | Expected |
|---|---|
| Wrong role | `worker` with the uid of `mike` → 64 |
| Bad run key | `prepare ../x` → 64 |
| Tampered config | `run.json` writable by the worker uid, or a symlink → 65 |
| Settings removed | `~/.claude/settings.json` and `skills/` present → gone after `prepare` |
| Fresh clone | a file left in `work/<handle>` → gone; the clone (from a local bare repo, `url` check bypassed by a test-only `allowFileUrl`) is at the branch; `head` printed |
| Missing branch | → 74 |
| Ion env | `ionEnv` → both files copied, mode 0600 |
| Exclude | `.git/info/exclude` holds `/.friday/` |
| Sweep | procs 10 (self), 11 (child of self), 20, 21 (uid quickwin), 30 (other uid) → STOP then KILL to 20 and 21 only |
| Sweep survivor | a process that never leaves the table → 75 |
| Resume detected | proc 20 (uid quickwin) with `environ` `FRIDAY_RESUME=tk_a` → `sessions` prints `{"resume":["tk_a"]}`; a bad value `FRIDAY_RESUME=../x` is ignored |
| No sweep over Resume | proc 20 with the marker → `prepare` exits 76 and `finish` exits 76, with no `kill` call |
| Stop spares Resume | proc 20 with the marker and its child 22, plus proc 21 → `stop` kills 21 only |
| Unreadable environ | `environ` returns null for proc 21 → it is swept, not counted as a session |
| Flags required | argv without `--strict-mcp-config` → 65, nothing spawned |
| Token | missing file → 77; present → the fake's env dump has `CLAUDE_CODE_OAUTH_TOKEN` and none of the engine-side secrets |
| No-stdin prompt | the fake's stdin equals `prompt.md` |
| Finish | outbox regular, bundle a symlink → `{ outbox: { kind: 'file' }, bundle: { kind: 'symlink' } }` |
| Read | `read <h> bundle` on a symlink → 65; on a 2 MiB outbox → 65 |
| Seal | a symlink in `job/` → 65; otherwise modes 0750/0640 and hashes printed |

### Remote (`bartleby-remote.test.ts`), with fake `ssh` and `sftp` scripts that dump argv and print canned output
| Case | Expected |
|---|---|
| Worker form | argv is `SSH_OPTS`, host, `sudo -n -u quickwin -H /srv/quickwin/bin/friday-runner prepare <key>`; contains `-n`; no `bash` |
| Unsafe word | a run key with a space → throws before spawning |
| Unreachable | ssh exits 255 → `BartlebyUnreachableError` |
| Resume open | runner exits 76 → `BartlebyResumeOpenError`, `transient: true` |
| Runner codes | 73 → `transient: true`; 74 → `false` |
| Upload batch | the batch file holds exactly the seven lines |
| Old runner | `ping` returns protocol 0 → `BartlebyRunnerError` naming provisioning |

### Launcher (`bartleby-launcher.test.ts`), with `FakeBartlebyRemote` (records calls; `startRun` runs `fakeClaude` locally)
| Case | Expected |
|---|---|
| Run without report | init-ok and success → `no_report`, exact note; run host `bartleby`, folder `/srv/quickwin/work/<h>`, commit and dirty flag; session id stored |
| Same flags as the Mac | the staged `run.json` argv has `--setting-sources ''`, `--strict-mcp-config`, no `--mcp-config`, `--plugin-dir /srv/quickwin/runs/<key>/job`, `dontAsk` |
| Env | `run.json` env has `GIT_CONFIG_GLOBAL=/srv/quickwin/etc/gitconfig`, both memory switches, no token |
| Settings for Bartleby | staged `merge-guard.sh` names `BARTLEBY_NODE`; guard config `workDir` is the clone; `Bash` matcher |
| Copy checked | the fake's `seal` returns one wrong hash → `RunFilesMismatchError`, no run record, `prepare` not called |
| Head moved | `prepare` head differs from `head_sha` → `MrHeadMovedError` |
| Prompt job folder | the staged `prompt.md` names `/srv/quickwin/runs/<key>/job` |
| Child branch moved | a child task, and the fake reader's `sha` differs from `head_sha` → `BranchMovedError`; `upload` and `prepare` not called |
| Top-level head moved | the same for a task with no parent → `MrHeadMovedError`; `upload` and `prepare` not called |
| Resume opened mid-run | `finish` throws `BartlebyResumeOpenError` → `failed`, the Resume note, handback not called |
| Branch lookup | no `source_branch` value, MR ref → branch from the fake reader's `mrDetail` |
| Reported | a handback returning `reported: true` → outcome `reported` |
| Handback skipped on stop | abort `'stop'` → `stopAll` called, handback not called, "Stopped by Mike." |
| Sweep failed after | `finish` throws code 75 → `failed`, the sweep note, handback not called |
| Rogue plugin | `rogue-plugin` init → `stopAll`, `failed` |
| Abort before record | `'stop'` during `prepare` → returns null, task `needs feedback` "Stopped by Mike.", no run record |
| Shutdown | → null, run open, `stopAll` called |
| Cleanup | after any end, `removeRunFiles(key)` called and the local stage and snapshot are gone |
| No Bartleby host | a `reviews` task → `HostNotAllowedError` |

### Host (`bartleby-host.test.ts`), `FakeClock`
| Case | Expected |
|---|---|
| Waiting note once | ping fails over three pumps → one "Waiting for Bartleby" note, reason returned each time, one ping per minute |
| 24 hours | advance 24 h + 1 min → `needs feedback` with `WAIT_EXPIRED_NOTE` |
| Recovery resets | fail, recover, fail again 23 h later → no escalation; a second note |
| Serial runs | two `run` calls → the second launcher call starts after the first resolves |
| Abort while queued | abort the second while it waits → launcher never called for it |
| Run files swept | first good ping → `sweepRunFiles` once |
| Wait for Resume | ping good, `resumeSessions` returns `['tk_a']` → reason "Mike has a Bartleby Resume session open.", one "Waiting for Bartleby" note, launcher not called |
| Resume 24 hours | the session stays open 24 h + 1 min → `needs feedback` with `RESUME_WAIT_EXPIRED_NOTE` |
| Resume closed | `resumeSessions` returns `[]` after the TTL → ready, waiting markers null |
| Resume check fails | `resumeSessions` throws a runner error → not ready, reason names the failure |

### Clones (`bartleby-clones.test.ts`)
| Case | Expected |
|---|---|
| Retention | clones for an open task, a task closed 2 days ago and one closed 8 days ago → only the last removed, its marker null |
| Active kept | the 8-day clone whose handle is active → kept |
| Resume kept | the 8-day clone whose handle has an open Resume session → kept |
| Resume check | marker set → true; after removal → false; a folder outside `work/` → false |

### Other
- `bartleby-imports.test.ts`: `RESUME_MARKER` equals FRI-13's `RESUME_MARKER_ENV`; compiled `runner.js` imports only `node:` modules, `./layout.js` and `./protocol.js`; `src/bartleby/launcher.ts` and `host.ts` do not import `node:child_process`.
- Modified-file tests: settings `bartleby.ssh_host` default and refusal of `a b`; `start-errors` classifies the three Bartleby transient errors; `checkInit` with `resolveCwd` identity; `validateRunFiles` with `readDir` and `isExecutable`; `startEngine` registers a Bartleby launcher and passes `bartlebyFolderExists` to the API.

## Notes
- Commit and MR title: `feat(bartleby): add the Bartleby runner and host adapter`.
- Build check: `npm --prefix engine run check`. Rerun `bartleby/provision.sh` to install the runner; FRI-29 runs the live probes.
- No SSH helper exists in the Friday repo yet; this adds one, built on FRI-1's `startProcess`.
- Each run clones Ion afresh (D-33), which costs a few minutes per run.

## Cross-plan notes
- FRI-16 (followed): paths from `layout.ts`; runner in `bartleby/bin/`; `BARTLEBY_CLAUDE`; `PATH = BARTLEBY_AGENT_PATH`; `GIT_CONFIG_GLOBAL = BARTLEBY_GIT_CONFIG`; the token read inside the runner; no `bash -l`; run folders `mike`-owned, group `quickwin`, 0750; clones named by handle; `ION_RESYNC_SCRIPT` passed to FRI-7; `.env` from `ION_ENV_DIR`. Extended: provisioning stages `runner/`. Bundle access: read as `quickwin` through `readFile` (FRI-16's second option).
- FRI-16's question (`quickwin`'s home lasting across runs): settled by D-40. Mike accepts the risk: `quickwin`'s home persists between runs, with no per-task home and no reset. The runner clears `~/.claude` settings, skills, hooks and plugins only (03 FR-8).
- FRI-7 (followed, extended BACKWARD): `renderRunFiles` with `BARTLEBY_NODE` and `/home/quickwin`, validated before the copy and checked by hash after it. `validateRunFiles` gains `readDir` and `isExecutable`.
- FRI-10 (followed, extended BACKWARD): reuses the args, env, snapshot, parser, init check and outcome code. `InitExpectation` gains `resolveCwd`.
- FRI-12 (followed, extended BACKWARD): `HostLauncher` for `bartleby`, registered in the default launchers; `ready()` owns the waiting note and 24-hour rule, cached for one minute; remote stop on `'stop'` and `'cancelled'`. `start-errors.ts` classifies the Bartleby transient errors. `run()` also returns null when it is aborted before a run record exists.
- FRI-13 (followed): `bartleby: { sshHost, user }` from settings, and `bartlebyFolderExists` from handled markers, with no SSH per click. The Bartleby Resume command's `FRIDAY_RESUME=<handle>` marker is detected by the runner's `sessions` subcommand (D-39).
- FRI-4 (followed): a `bartleby` section in the one settings file.
- D-38: Bartleby runs one task at a time, with no editable limit (FRI-12's `BARTLEBY_RUN_LIMIT = 1`; the host lock is a second guard).
- D-39: Bartleby runs wait while a Resume session is open, and the between-run sweep never runs over one (see Runner and Host).
- Ask: to FRI-18: implement `HandbackProcessor` (validate `OutboxFile`, apply the finish entry, return `reported: true` once the task status is set), fetch the bundle with `remote.readFile(handle, 'bundle', dest)`, and pass it as `EngineOptions.handback`. Amend `BARTLEBY_REPORTING`'s bundle sentence if your fetch needs a specific range.
- Ask: to FRI-21 and FRI-22: put `source_branch` (and `last_seen_sha` for rebases) in the child's prompt values, so the clone branch and head check need no MR lookup.
- Ask: to FRI-29: run the 03 AT-3 and 06 AT-6 probes through `friday-runner`; confirm the init field names on Bartleby; plant a background `quickwin` process and check that the next run's `prepare` ends it.
- Ask: to FRI-26: Settings shows "Bartleby: one task at a time", with no editable Bartleby limit (D-38).

## Code Comment Guidelines
Avoid comments in code. Details around why code was written or what it does belong in the git commit, not in the source files. Comments which are absolutely vital (security warnings, "do not edit" notes, a `gitleaks:allow` suppression marker on a fixture value) may be included in the source files. So-called 'step comments', i.e. '// initialize connection', '// provide user name', etc. should never be placed in source files. Never reference a spec, plan, or decision-record ID in a code comment, such as '// per AC-3' or '// see D-10'. The ID means nothing to a reader without that document open, and that context belongs in the plan or the git commit, not the source file. This rule applies equally to test names and descriptions (`it('...')`, `describe('...')`). Name the behavior under test, never the criterion or plan ID.

## Revision 2026-12-13
- Directive 1 (review 3 part 2): Phase A step 5 passes `jobDir: '<remote>/job'` to `renderPrompt` and no longer puts `job_dir` in `values`; added the "Prompt job folder" launcher test.
- Directive 4: added `BranchMovedError` and step 2a, which checks the expected sha against GitLab before the snapshot; a child task whose branch moved escalates at once, a top-level task still gets `MrHeadMovedError`. Step 8 applies the same rule. Added the two launcher tests.
- D-38: Bartleby runs one task at a time with no editable limit. Removed the `run_limits.bartleby` wording and its open question; the host lock is now described as a second guard behind FRI-12's `BARTLEBY_RUN_LIMIT = 1`. Updated the ask to FRI-26.
- D-39: added Resume session detection. The runner's new `sessions` subcommand finds `quickwin` processes carrying FRI-13's `FRIDAY_RESUME` marker; `ready()` returns "Mike has a Bartleby Resume session open." with the usual "Waiting for Bartleby" note and 24-hour escalation; `prepare` and `finish` refuse to sweep while a session is open (exit 76); `stop` spares the session; the clone keeper keeps a clone with an open session. Noted the residual risk of a faked marker. Added runner, remote, launcher, host and clone tests.
- D-40: the home-folder question is settled; `quickwin`'s home persists between runs.
- Iteration 2: added `RESUME_WAIT_EXPIRED_NOTE`; a 24-hour hold caused by an open Resume session escalates with it instead of `WAIT_EXPIRED_NOTE`, and the "Resume 24 hours" host test expects it.
