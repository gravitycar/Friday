# Implementation Plan: FRI-10 — Claude run launcher and stream parser

## Executive Summary
This plan builds the part of the engine that starts one Claude agent for one task and works out what happened. Before a run it freezes a read-only copy of the job's folder, writes the run's rulebook, and builds a clean environment that holds no tokens. It starts `claude` with flags that shut out Mike's own settings and anything a reviewed repo might plant. While the run goes, it reads Claude's live event stream. It stops the run at once if anything unexpected loaded, and it picks up the session id, the cost, a budget stop or a usage limit. When the run ends, it writes the run record and moves the task on, including "The run ended without a report." The Mac uses all of it, and the Bartleby runner (FRI-17) reuses the shared parts.

## Spec Context
02 FR-6 (run record), FR-10 (finish report), FR-16 (budget cap), 03 FR-2 (no tokens in the agent's environment), FR-8 (only the profile applies), FR-9 (MCP with run binding) and 06 FR-8 (a run keeps its version, and the record holds the commit and a dirty flag). FRI-12 decides when to call the launcher. This item decides how one run starts and ends.

Catalog item: FRI-10 — Claude run launcher and stream parser
Specification section: 02 FR-6, FR-10, FR-16, FR-17 (detection only); 03 FR-2, FR-4, FR-8, FR-9; 06 FR-1, FR-8, RISK-2
Acceptance criteria addressed: 02 AC-4, 03 AC-1 (Mac), 03 AC-4 (flags; FRI-29 runs the live probe), 06 AC-3, 06 AC-6 (Mac; flags and init check, live probe in FRI-29), 06 AC-7

Constraints observed:
- 01 DO-NOT-4: the argument builder always passes `--permission-mode dontAsk`, and no input can change it. A test assembles the two bypass strings from fragments and checks that neither appears in the args or in the written files.
- 01 DO-NOT-5: the agent's environment is built from an allowlist, not from `process.env`, and is then checked against token-like names and values (`AgentEnvError`). The MCP config gives the server only a run-binding token, which is not a GitLab or Shortcut credential.
- 01 DO-NOT-1 to DO-NOT-3: nothing here calls GitLab. The merge guard is attached through FRI-7's settings file on every run.
- 01 DO-NOT-6: test fixtures use placeholder tokens marked `// gitleaks:allow`.
- 01 DO-NOT-8: everything is passed per run through flags and per-run files. Nothing is written under `~/.claude`.
- 06 DO-NOT-1: the profile and the command lines come only from `jobDefinition(key).hosts[host]`. The snapshot refuses a skill that declares `allowed-tools`, because that would let a job file widen a run's permissions.
- 06 DO-NOT-2: the snapshot and the record hold no job settings. The run record holds only the commit and the dirty flag.
- 01 DO-NOT-7: not touched.

## Dependencies
- **Blocked by**: FRI-3 (`Store`, `TaskRecord`, `runs.start/setSession/end`, `tasks.escalate/requeue/find`, `RunOutcome`), FRI-7 (`writeRunSettings`, `RunPermissionInput`), FRI-9 (`WorkFolders.lease/prepareFor`, `WorktreeFolder`, `workRoot()`, `assertWorkPath`, `runGit`).
- **Uses**: FRI-1 (`startProcess`, `appSupportDir`, `ensureDir`, `Logger`, `tempRoot`), FRI-4 (`JobFile`, `jobDefinition`, `renderPrompt`, `repoFor`, `EngineSettingsFile`, `resolvedCheckout`), FRI-6 (`parseMrRef`, `GateContext` shape), FRI-8 (`JobLibrary.job(key)`, which the caller passes in).
- **Blocks**: FRI-12 (calls `MacRunLauncher.run`), FRI-14 (resolves `RunBindings`), FRI-17 (reuses the args, env, parser, init check and outcome code).
- **POC reused or changed**: `src/runner.ts:131-138` (`claudeArgs`). The flag shape is kept, but `--output-format json` becomes `stream-json --verbose`, and `--allowed-tools`/`--disallowed-tools` are dropped in favor of `--settings`. `:96-108` (`agentEnv`) spread `process.env` into the agent, and that is replaced with an allowlist. `:163-166` (the prompt on stdin) is kept. `:168-177` parsed only the last stdout line and is replaced by the stream parser. `:179-190` (`ESCALATIONS:` text) is replaced by `finish_task`. `:185` checked `subtype`, which stays `success` on a 429 (web research section 3), so v1 uses `is_error` and the rate-limit event. `:210-214` (keep the work folder for Resume) is now FRI-9's retention. Test idea from `test/processes.test.ts:124-153` (a fake `claude` script on disk) and `test/core.test.ts:121-133` (no bypass in the args).

## File Changes

### New Files
- `engine/src/runs/claude-args.ts`: `buildClaudeArgs`
- `engine/src/runs/agent-env.ts`: `buildAgentEnv`, `assertNoServiceToken`
- `engine/src/runs/job-snapshot.ts`: `snapshotJob`, `jobVersion`, `jobPluginName`
- `engine/src/runs/stream.ts`: `StreamParser`, event types, `parseResetText`
- `engine/src/runs/init-check.ts`: `checkInit`, `BUILTIN_PLUGIN_PREFIX`
- `engine/src/runs/outcome.ts`: `decideOutcome`, `applyOutcome`, `NO_REPORT_NOTE`
- `engine/src/runs/bindings.ts`: `RunBindings`
- `engine/src/runs/mcp-config.ts`: `writeMcpConfig`
- `engine/src/runs/prompt.ts`: `promptValues`, `encodePromptValues`, `MAC_REPORTING`
- `engine/src/runs/launcher.ts`: `MacRunLauncher`, `sweepRunFiles`
- `engine/src/runs/errors.ts`, `engine/src/runs/index.ts`
- `engine/test/support/fake-claude.ts`: writes a fake `claude` script
- `engine/test/fixtures/stream/*.jsonl`: `init-ok`, `success`, `rate-limited`, `budget`, `auth-failure`, `rogue-plugin`, `subscription-limit-text`
- Tests: `engine/test/runs-args-env.test.ts`, `runs-snapshot.test.ts`, `runs-stream.test.ts`, `runs-init-check.test.ts`, `runs-outcome.test.ts`, `runs-launcher.test.ts`

### Modified Files
- `engine/src/paths.ts`: add `runFilesRoot()` = `appSupportDir()/runs` and `snapshotsRoot()` = `workRoot()/snapshots`
- `engine/test/paths.test.ts`: cases for both

## Implementation Details

### Run keys and folders
Each run gets `runKey = <handle>-<UTC yyyymmddHHMMss>-<4 hex>`, for example `tk_ab…-20261214160000-9f3c`. It is made before the run record exists, because the snapshot gives the commit that `runs.start` needs.
- `snapshotsRoot()/<runKey>/` holds the job snapshot. It sits under `~/Library/Friday`, so it passes FRI-9's `assertWorkPath`, and the agent may read it as a FRI-7 read root.
- `runFilesRoot()/<runKey>/settings/` holds FRI-7's four files. `runFilesRoot()/<runKey>/mcp.json` holds the MCP config. Both are under `~/Library/Application Support/Friday/`, which 03 FR-5 denies to the agent, so the binding token cannot be read.

Both folders are removed when the run ends. `sweepRunFiles()` removes everything under both roots. FRI-12 calls it at engine start, before the first run, when no run can be in progress.

### Arguments (`claude-args.ts`), shared by both hosts

```typescript
export interface ClaudeArgsInput {
  settingsPath: string; mcpConfigPath: string | null;   // null on Bartleby
  pluginDirs: readonly string[];                        // job snapshot first
  model: ModelAlias; budgetUsd: number; sessionName: string;
}
export function buildClaudeArgs(i: ClaudeArgsInput): string[];
```

The output is in this fixed order:
1. `-p`, `--output-format stream-json --verbose`
2. `--setting-sources ""`, the empty string as its own array element
3. `--settings <settingsPath>`, `--permission-mode dontAsk`
4. `--strict-mcp-config`, plus `--mcp-config <path>` when `mcpConfigPath` is set
5. `--plugin-dir <dir>` for each plugin dir
6. `--model <alias>`, `--max-budget-usd <String(budgetUsd)>`, `-n <sessionName>`

Checks: every path must be absolute, `budgetUsd` must be a finite number above 0, `model` must be in `MODEL_ALIASES`, and `sessionName` must match `^[a-z0-9-]{1,80}$`. Otherwise it throws `RunLaunchError`. The session name is `friday-<job>-<handle with _ replaced by ->`.

### Agent environment (`agent-env.ts`), shared

```typescript
export interface AgentEnvInput { host: Host; home: string; user: string; path: string; tmpdir: string; claudeOAuthToken?: string }
export function buildAgentEnv(i: AgentEnvInput): Record<string, string>;
export function assertNoServiceToken(env: Readonly<Record<string, string>>): void;   // throws AgentEnvError
```

The environment is built from these keys only:
- `HOME`, `USER`, `LOGNAME`, `PATH`, `TMPDIR`, `SHELL=/bin/bash`, `LANG=en_US.UTF-8`
- `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1`, `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, `DISABLE_AUTOUPDATER=1`
- `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_TERMINAL_PROMPT=0` (from the FRI-9 ask)

On Bartleby, and only there, it adds `CLAUDE_CODE_OAUTH_TOKEN`, which is the Claude login (03 FR-2). On the Mac it throws if a token is given.

The engine's own environment never passes through. So `ANTHROPIC_API_KEY`, `CLAUDE_CONFIG_DIR`, `SSH_AUTH_SOCK`, `GITLAB_*`, `GLAB_*`, `SHORTCUT_*` and `FRIDAY_*` cannot reach the agent.

`assertNoServiceToken` refuses:
- any key matching `/TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE|CREDENTIAL|AUTH_SOCK/i`, except `CLAUDE_CODE_OAUTH_TOKEN` on Bartleby
- any value matching `/glpat-|gldt-|glrt-/`

It runs on every built environment. The Mac `PATH` is `<dirname(claudeBin)>:/usr/bin:/bin:/usr/sbin:/sbin`. `git` is in `/usr/bin`, and the hook carries its own absolute node path (FRI-7).

### Job snapshot and version (`job-snapshot.ts`)

```typescript
export interface JobSnapshot { dir: string; pluginName: string; skills: readonly string[]; commit: string; dirty: boolean }
export function jobPluginName(key: JobKey): string;            // `friday-${key}`
export async function jobVersion(checkout: string, job: JobFile): Promise<{ commit: string; dirty: boolean }>;
export async function snapshotJob(job: JobFile, checkout: string, dir: string): Promise<JobSnapshot>;
```

`jobVersion` runs FRI-9's `runGit` with `config: { 'core.symlinks': 'true' }`, so that an ordinary checkout does not read as changed:
- `commit` = `git -C <checkout> rev-parse HEAD`
- `dirty` is true when either of these holds:
 - `git -C <checkout> status --porcelain --untracked-files=all -- jobs/<key>` prints anything
 - `sha256(job.text)` differs from `sha256` of the `job.md` on disk, meaning the engine is running a last-good version while the file holds a newer, bad edit (06 FR-8)

A failed git call, which includes a checkout that is not a repository, throws `JobVersionUnavailableError` naming the checkout.

`snapshotJob(job, checkout, dir)` steps:
1. `assertWorkPath(dir)`, then create `dir` with mode `0o700`. It must not exist yet.
2. Write `job.md` from `job.text`, the last-good text and not the file on disk (FRI-8 ask).
3. Copy `skills/` and `playbooks/` from `job.folder` when they are present, walking with `lstat`. A symlink, or any entry that is not a regular file or folder, throws `JobSnapshotError` naming the path. So does a total size over 20 MiB.
4. For each `skills/<name>/SKILL.md`: `<name>` must match `^[a-z0-9][a-z0-9-]{0,63}$`, and the front matter must not have an `allowed-tools` line. Either failure throws `JobSnapshotError`.
5. Generate `.claude-plugin/plugin.json` as `{"name":"friday-<key>","version":"0.0.0-<commit 12>","description":"Friday <key> job skills"}`. It is generated only in the snapshot (FRI-4 note), and the fixed name pins skill names to `friday-<key>:<skill>`.
6. Make it read-only: files `0o444`, then folders `0o555`, deepest first.

`removeSnapshot(dir)` first sets folders back to `0o700`, then calls `fs.rm`.

### Run binding (`bindings.ts`)

```typescript
export interface RunBinding {
  token: string; task: string; runId: number; job: JobKey; runMode: JobMode;
  reported: boolean; expired: boolean;
}
export class RunBindings {
  issue(b: { task: string; runId: number; job: JobKey; runMode: JobMode }): RunBinding;
  resolve(token: string): RunBinding | undefined;     // undefined once revoked
  markReported(token: string): void;                  // FRI-14 calls it after finish_task succeeds
  revoke(token: string): RunBinding | undefined;      // returns the final state
  toGateContext(b: RunBinding): GateContext;          // { task, runId, origin: 'agent', runMode }
}
```

The token is `rb_` plus lowercase base32 of `crypto.randomBytes(20)`. Bindings live in memory only, and a restart drops them, which expires every binding with its run (03 FR-9). `resolve` checks the token with `timingSafeEqual` against each entry after a length check.

### MCP config (`mcp-config.ts`)

```typescript
export interface McpLaunch { command: string; args: readonly string[] }   // supplied by FRI-14/FRI-15
export async function writeMcpConfig(file: string, launch: McpLaunch, bindingToken: string): Promise<void>;
```

It writes `{"mcpServers":{"friday":{"type":"stdio","command":…,"args":[…],"env":{"FRIDAY_RUN_BINDING":"<token>"}}}}`, plus `FRIDAY_ROOT` when it is set, so that tests reach the test socket. The file has mode `0o400`. The server key is `friday` (FRI-7). `command` must be absolute.

### Prompt (`prompt.ts`)

```typescript
export function encodePromptValues(values: Readonly<Record<string, string>>): string;   // JSON, sorted keys
export function promptValues(task: TaskRecord): Record<string, string>;                // throws TaskPromptValuesError
export const MAC_REPORTING: string;
```

- For `ad-hoc`, the value is `{ task_prompt: task.prompt }`.
- For any other job, `task.prompt` must be a JSON object of string values, as written by `encodePromptValues`.

The values live on the task and are rendered at run start, so an edited `job.md` applies to the next run and never to one already running (06 AC-3).

`MAC_REPORTING` is appended after `renderPrompt(...)`:

> How to finish: call Friday's `finish_task` tool exactly once. Use status "done-auto" when you settled everything, or "needs feedback" with every open question in the notes. Request outward actions only through Friday's action tools. If the run ends without `finish_task`, Friday hands the task to Mike.

### Stream parser (`stream.ts`), shared

```typescript
export interface InitInfo {
  sessionId: string | null; cwd: string | null; permissionMode: string | null;
  plugins: string[]; pluginErrors: unknown[]; skills: string[];
  mcpServers: { name: string; status: string }[]; mcpServerErrors: unknown[];
}
export interface ResultInfo {
  subtype: string | null; isError: boolean; text: string; costUsd: number | null; sessionId: string | null;
  terminalReason: string | null; apiErrorStatus: number | null; apiErrorType: string | null;
  permissionDenials: unknown[];
}
export interface UsageLimitSignal { resetsAt: Date | null; kind: 'timed' | 'credits'; source: 'event' | 'result-text' | 'api-429' | 'assistant-error' }
export interface StreamSummary {
  init: InitInfo | null; result: ResultInfo | null; sessionId: string | null;
  usageLimit: UsageLimitSignal | null; badLines: number; firstBadLine: string | null;
}
export class StreamParser {
  constructor(opts: { now: () => Date; log: Logger; onInit?: (i: InitInfo) => void });
  push(line: string): void;
  summary(): StreamSummary;
}
export function parseResetText(text: string, now: Date): Date | null;
```

How `push` handles each line:
- Empty lines are skipped.
- `JSON.parse` failure: `badLines += 1`, keep the first 300 characters as `firstBadLine`, log at `warn`.
- `type: 'system', subtype: 'init'` builds `InitInfo`:
 - A plugin or skill entry may be a string or `{ name }`.
 - `onInit` is called once. A second init is logged and ignored.
 - The `session_id` from the init is taken as soon as it arrives.
- `type: 'rate_limit_event'`:
 - `status === 'rejected'` sets `usageLimit`. The reset is `resetsAt * 1000`, which is epoch seconds (probed), and `kind: 'credits'` when `errorCode === 'credits_required'`.
 - Any status other than `allowed` is logged at `info` with the raw `rate_limit_info`, to learn the real shapes (web research, probe 6).
- `type: 'assistant'` with `error === 'rate_limit'` sets `usageLimit` from `assistant-error` when none is set yet.
- `type: 'system', subtype: 'api_retry'` is logged at `info`.
- `type: 'result'` builds `ResultInfo`. Then, only if `usageLimit` is still null:
 - Text matching `/You've hit your (session|weekly|Opus|Sonnet|Fable) limit/` gives `result-text`, with `parseResetText`.
 - Text matching `/spend limit|Credit balance is too low|credits required/i` gives `kind: 'credits'`.
 - `terminalReason === 'blocking_limit'`, or `apiErrorStatus === 429` with `apiErrorType === 'rate_limit_error'`, gives `api-429` with a null reset.
 - The auth failure ("Not logged in") sets nothing.
- Any other `type` is ignored. The stream carries many event kinds (`user`, `assistant`, partial messages) that do not affect the outcome. This is a deliberate silent skip:
 - The events that decide the outcome are listed above, and each one is handled.
 - Failing on an unknown type would fail every run whenever Claude Code adds an event.
 - A run whose stream lacks an init or a result still fails loudly in `decideOutcome`.

`parseResetText` reads `resets (Mon|…|Sun )?H(:MM)?(am|pm)` and returns the next such local time after `now`. Anything else returns null, and FRI-12 then uses the one-hour default.

### Init self-check (`init-check.ts`), shared

```typescript
export const BUILTIN_PLUGIN_PREFIX = 'cc-plugin-';
export interface InitExpectation {
  plugins: readonly { name: string; skills: readonly string[] }[];   // job plugin, then extras (FRI-20)
  mcpServers: readonly string[];          // ['friday'] on the Mac, [] on Bartleby
  cwd: string;                            // realpath of the work folder
}
export function checkInit(init: InitInfo, exp: InitExpectation): string[];   // problems; empty means pass
```

The init event passes only when all of these hold:
- Every loaded plugin is an expected one or starts with `BUILTIN_PLUGIN_PREFIX`, and every expected plugin is loaded.
- `pluginErrors` and `mcpServerErrors` are empty.
- Every expected skill appears as `<plugin>:<skill>`.
- The MCP server names equal the expected names exactly, and each one has `status === 'connected'`.
- `permissionMode === 'dontAsk'`.
- `realpath(init.cwd)` equals `exp.cwd`.

Each problem is one sentence that names the item.

### Outcome (`outcome.ts`), shared

```typescript
export const NO_REPORT_NOTE = 'The run ended without a report.';
export type StopReason = 'stop' | 'cancelled' | 'shutdown';
export interface RunEnd {
  exec: ExecResult; summary: StreamSummary; reported: boolean;
  initProblems: string[] | null;          // null when no init arrived
  stopReason: StopReason | null; budgetUsd: number; timeoutMs: number; stderrTail: string;
}
export interface OutcomeDecision { outcome: RunOutcome; detail: string | null; taskNote: string | null; taskAction: 'none' | 'escalate' | 'requeue' }
export function decideOutcome(e: RunEnd): OutcomeDecision;
export function applyOutcome(store: Store, handle: string, runId: number, e: RunEnd, d: OutcomeDecision): void;
```

`decideOutcome` checks these rules in order, and the first match wins:
1. `initProblems` is non-empty: `failed`, escalate with "The run did not start safely: <problems joined>."
2. `reported`: `reported`, with no task change, because `finish_task` (FRI-14) already set the status.
3. `stopReason === 'stop'`: `stopped`, escalate with "Stopped by Mike." (02 FR-15). `cancelled`: `stopped`, no task change, because the task is already closed.
4. `summary.usageLimit`, with `kind: 'timed'`: `usage_limit`, requeue with "Waiting for Claude's usage limit to reset at <time or 'in about an hour'>." With `kind: 'credits'`: `usage_limit`, escalate with "Claude reported that it needs usage credits or a higher spend limit."
5. `result.subtype === 'error_max_budget_usd'` or `terminalReason === 'budget_exhausted'`: `budget_cap`, escalate with "The run hit its $<budget> budget cap after spending $<cost, 2 dp>." (02 FR-16).
6. `init` is null, while the result exists or the exit code is 0: `failed`, escalate with `NO_REPORT_NOTE + " Claude sent no start-up event, so the run's plugins could not be checked."`
7. Exit code 0, a result with `isError` false, and not timed out: `no_report`, escalate with exactly `NO_REPORT_NOTE` (02 FR-10, AC-4).
8. Otherwise: `failed`, escalate with `NO_REPORT_NOTE` plus one detail sentence. The sentence is the first that applies: timed out after N minutes, output overflow, could not start `claude` (`spawnError`), the first 300 characters of the result text, or `stderrTail`, or "Claude exited with code N."

`shutdown` never reaches `decideOutcome`, as described under the launcher.

`applyOutcome` runs in one `store.transaction`:
- `runs.end(runId, { outcome, cost_usd: summary.result?.costUsd ?? null, session_id: summary.sessionId, detail })`
- Then the task action, but only when `tasks.find(handle)` is still open. A closed task is never touched.
- `requeue` calls `tasks.requeue(handle, note)`.

### Launcher (`launcher.ts`), Mac

```typescript
export interface LauncherDeps {
  store: Store; folders: WorkFolders; bindings: RunBindings; log: Logger;
  settings: () => EngineSettingsFile; claudeBin: string; mcpLaunch: McpLaunch;
  now?: () => Date; timeoutMs?: number;            // default DEFAULT_RUN_TIMEOUT_MS = 90 min
  nodePath?: string; keepRunFiles?: boolean;       // tests
}
export interface RunExtras {                       // FRI-20's reviewer-skill snapshot
  readRoots?: readonly string[]; plugins?: readonly { dir: string; name: string; skills: readonly string[] }[];
  values?: Readonly<Record<string, string>>;       // command-line values such as skill_dir
}
export interface MacRunRequest { task: TaskRecord; job: JobFile; isRetry?: boolean; signal?: AbortSignal; extras?: RunExtras }
export interface RunReport {
  runId: number; outcome: RunOutcome; detail: string | null; costUsd: number | null; sessionId: string | null;
  usageLimit: UsageLimitSignal | null; permissionDenials: unknown[];
}
export class MacRunLauncher {
  constructor(deps: LauncherDeps);
  run(req: MacRunRequest): Promise<RunReport | null>;   // null only for a 'shutdown' stop
}
export async function sweepRunFiles(): Promise<void>;
```

`run` has three phases.

Phase A has no run record yet. Its errors are rethrown to FRI-12.
1. `jobDefinition(task.job).hosts.mac` must exist, or it throws `HostNotAllowedError`. `job.key` must equal `task.job`.
2. `values = promptValues(task)`, and `mr = parseMrRef(task.ref)`.
3. `lease = folders.lease(task.handle)`. Everything after this point is in `try/finally`, which releases the lease.
4. `folder = await folders.prepareFor(handle, mr, { expectedHeadSha: values.head_sha, signal })`.
5. `snap = await snapshotJob(job, resolvedCheckout(settings()), snapshotsRoot()/<runKey>)`.

Phase B has a run record, and its errors are caught.
6. `run = store.runs.start({ task, host: 'mac', folder: folder.path, job_commit: snap.commit, job_folder_dirty: snap.dirty, is_retry })`.
7. `binding = bindings.issue({ task, runId, job, runMode: job.settings.mode })`.
8. `writeRunSettings` (FRI-7) with these inputs:
 - `profile`, and `commandLines` from the host spec
 - `workDir: folder.path`, and `readRoots: [snap.dir, ...extras.readRoots]`
 - `values: { ...values, task_ref, job_dir: snap.dir, ...(mr && { project: mr.project, mr_iid: String(mr.iid) }), ...extras.values }`
 - `home: os.homedir()`, and `defaultBranch` from `repoFor` (`'master'` when there is no MR)
 - output dir `runFilesRoot()/<runKey>/settings`
9. `writeMcpConfig(runFilesRoot()/<runKey>/mcp.json, …)`.
10. `prompt = renderPrompt({ job, taskName, taskRef, mode, jobDir: snap.dir, values }) + '\n\n' + MAC_REPORTING`. `job_dir` is not put in `values`: FRI-4 fills it as a common placeholder from `jobDir`, and a `job_dir` value would throw `PlaceholderConflictError`. Step 8's command-line values keep `job_dir: snap.dir`.
11. `env` = `buildAgentEnv({ host: 'mac', … })`, then `assertNoServiceToken(env)`.
12. `startProcess(claudeBin, buildClaudeArgs(…), { cwd: folder.path, env, input: prompt, timeoutMs, signal, onStdoutLine: parser.push, onStderrLine: keepTail(20) })`.
 - `onInit` runs `checkInit`. When there are problems, it calls `proc.stop()` straight away.
 - The session id goes to `runs.setSession` as soon as the init arrives, so Resume works even for an interrupted run.
13. Await `proc.result`. `stopReason` is `signal.reason` when it is one of the three `StopReason` values, else `'stop'` whenever `exec.aborted` is true.
14. If `stopReason === 'shutdown'`, return null without ending the run or touching the task. The engine is exiting, and at the next start FRI-3's `markInterrupted` plus FRI-12's single retry handle it (02 FR-19).
15. `revoked = bindings.revoke(token)`. Then `decideOutcome({ …, reported: revoked.reported })`, then `applyOutcome`, then return the report.

When any step from 7 to 12 throws, the run ends `failed` with the error message as `detail`, and the task is escalated with "The run could not start: <message>." No agent was started, and the launcher returns a report.

The `finally` block revokes the binding if it is still active and releases the lease. Unless `keepRunFiles` is set, it also removes `runFilesRoot()/<runKey>` and the snapshot.

Accepted limit: the prompt is on stdin before the init check runs. A failed check stops the process within milliseconds of the init event, which comes before the first model turn. So at most a turn's start is spent.

## Error Handling
All classes extend `RunLaunchError` (`errors.ts`).
- `HostNotAllowedError`, `TaskPromptValuesError`, `JobSnapshotError`, `JobVersionUnavailableError` and `AgentEnvError` before the run record exist → thrown. FRI-12 escalates the task with the message.
- FRI-9 errors (`MrHeadMovedError` and the others) → rethrown unchanged.
- FRI-7's `RunSettingsInvalidError` or `CommandLineError`, an MCP config write failure, or `AgentEnvError` after the run record exists → the run ends `failed`, the task is escalated, and no agent starts.
- A failed init check → the process is stopped, the outcome is `failed`, and the task is escalated with each problem.
- A missing init event or result, a non-zero exit, a timeout or an overflow → `failed` with `NO_REPORT_NOTE` plus the detail.
- `runs.end` throws (for example a database error) → it is logged at `error` and rethrown after the `finally` cleanup. Nothing is swallowed.
- Silent skips, each justified above: unknown stream event types, and a second init event.

## Unit Test Specifications
All tests use `node:test`. `fakeClaude(dir, opts: { lines: string[]; exitCode?: number; holdUntil?: string; dump: string })` writes an executable `/bin/sh` script. The script saves its argv (one per line), its `env`, its stdin and its cwd under `dump`, then prints the fixture lines. With `holdUntil`, it waits for a file to appear before exiting. Bypass strings in tests are built from fragments.

### Arguments and environment (`runs-args-env.test.ts`)
| Case | Expected |
|---|---|
| Fixed flags | the args contain `--setting-sources` followed by `''`, `--strict-mcp-config`, `--permission-mode dontAsk`, `--output-format stream-json`, `--verbose`, `--settings <p>`, `--mcp-config <p>`, `--plugin-dir <snap>` |
| No bypass | the bypass flag does not appear in the args, the settings file or the MCP config, and the bypass mode value does not appear as a whole word, matched case-sensitively, so FRI-7's `disableBypassPermissionsMode` key does not trip it |
| Bartleby form | `mcpConfigPath: null` → `--strict-mcp-config` is present and `--mcp-config` is absent |
| Bad input | budget 0, a relative path, or model `gpt` → `RunLaunchError` |
| Tokens dropped | the test sets `GITLAB_TOKEN`, `SHORTCUT_API_TOKEN`, `ANTHROPIC_API_KEY`, `SSH_AUTH_SOCK` and `CLAUDE_CONFIG_DIR` in the engine's env → none of them is in `buildAgentEnv` output |
| Memory off | `CLAUDE_CODE_DISABLE_CLAUDE_MDS` and `CLAUDE_CODE_DISABLE_AUTO_MEMORY` are both `1` |
| Mac refuses a login token | `claudeOAuthToken` on `mac` → `AgentEnvError` |
| Token-shaped value | an env whose value contains `glpat-` → `AgentEnvError` |

### Snapshot (`runs-snapshot.test.ts`), with a temp git checkout
| Case | Expected |
|---|---|
| Copy | `job.md` (the last-good text), `skills/x/SKILL.md`, `playbooks/ion.md` and `.claude-plugin/plugin.json` with name `friday-pipelines` are copied; the files are read-only |
| Last-good text | the disk `job.md` differs from `job.text` → the snapshot holds `job.text`, and `dirty` is true |
| Clean | an unchanged committed job → `dirty` false; `commit` equals `HEAD` |
| Edited skill | an uncommitted change in `skills/` → `dirty` true |
| Symlink | `playbooks/k` → `~/.ssh` → `JobSnapshotError` |
| allowed-tools | a SKILL.md with `allowed-tools:` → `JobSnapshotError` |
| Not a repo | a checkout with no `.git` → `JobVersionUnavailableError` |
| Removal | `removeSnapshot` deletes the read-only tree |

### Stream (`runs-stream.test.ts`)
| Case | Expected |
|---|---|
| Success fixture | `sessionId`, `costUsd: 0.12`, `isError` false, init plugins and skills parsed |
| Rejected event | the probed shape with `status: 'rejected'`, `resetsAt: 1797209400` → `resetsAt` is `2026-12-14T01:30:00Z`, `kind: 'timed'`, `source: 'event'` |
| Credits | `errorCode: 'credits_required'` → `kind: 'credits'` |
| Allowed event | `status: 'allowed'` → `usageLimit` null |
| 429 result | the probed `is_error`/429/`rate_limit_error` result → `api-429`, reset null |
| Subscription text | "You've hit your session limit · resets 3:45pm" at a fixed `now` → the next local 15:45 |
| Auth failure | "Not logged in" → no `usageLimit` |
| Junk line | `not json` → `badLines` 1, other events still parsed |
| Split line | a JSON line delivered whole by `onStdoutLine` → parsed |

### Init check (`runs-init-check.test.ts`)
| Case | Expected |
|---|---|
| Pass | the job plugin, a `cc-plugin-x` plugin, the skill `friday-reviews:a`, `friday` connected, `dontAsk`, a matching cwd → `[]` |
| Rogue plugin | an extra `metarouter` plugin → one problem naming it |
| Missing skill | `friday-reviews:a` absent → a problem |
| Plugin error | a non-empty `plugin_errors` → a problem |
| MCP | an extra `projsrv` server, or `friday` with status `failed` → a problem |
| Mode | `permissionMode: 'default'` → a problem |
| Extra plugin | a FRI-20-style extra plugin, expected → pass |

### Outcome (`runs-outcome.test.ts`)
| Case | Expected |
|---|---|
| No report | exit 0, a success result, not reported → `no_report`, note exactly "The run ended without a report." |
| Reported | `reported: true` → `reported`, no task change |
| Budget | an `error_max_budget_usd` result with cost 5.03, budget 5 → `budget_cap`, the note names $5 and $5.03 |
| Usage | a timed signal → `usage_limit`, `requeue` |
| Credits | → `usage_limit`, `escalate` |
| Stop | `stopReason: 'stop'` → `stopped`, "Stopped by Mike." |
| Cancelled | a closed task → the run ends `stopped`, and the task's status and notes are unchanged |
| Crash | exit 1, no result, stderr "boom" → `failed`, the note starts with the no-report sentence and contains "boom" |
| Init failed beats report | problems plus `reported` → `failed` |
| Cost recorded | `applyOutcome` → the run cost is 0.12, and the task's cost rolls up |

### Launcher (`runs-launcher.test.ts`)
These use `tempRoot()`, FRI-9's git fixtures, a test `JobFile`, a `fakeClaude` binary and `mcpLaunch` pointing at `/bin/echo`.
| Case | Expected |
|---|---|
| Run without report | the fake prints init-ok and success, then exits 0 → the task is `needs feedback` with the exact note; the run record has `outcome: 'no_report'`, the session id, the cost, the commit and `job_folder_dirty` |
| Reported run | the test calls `bindings.markReported(token)` (read from the dumped `mcp.json`) before the fake exits → `reported`, task status unchanged |
| Env dump | the dumped env has none of the five engine-side secrets set by the test |
| Prompt kept per run | run A holds (`holdUntil`) on job text v1; run B starts with v2 → A's stdin has the v1 body and B's has v2, and A's snapshot `job.md` is v1 |
| Rogue plugin stops the run | the fake prints `rogue-plugin` init, then sleeps → the process is stopped, `failed`, the note names the plugin |
| Settings invalid | `writeRunSettings` is stubbed to throw → the run ends `failed`, the note "The run could not start: …", and the fake never ran (no dump) |
| Binding expires | after `run` returns, `bindings.resolve(token)` is undefined |
| Lease released | after `run`, `folders.lease(handle)` succeeds |
| Run files removed | both run folders are gone afterwards |
| Shutdown | abort with reason `'shutdown'` → returns null, the run is still open, and the task is `in progress` |
| No Mac host | a `rebases` task → `HostNotAllowedError`, and no run record |
| Sweep | leftover folders under both roots → `sweepRunFiles` removes them |

## Notes
- Commit and MR title: `feat(engine): add the Claude run launcher, stream parser and run outcomes`.
- Build check: from `engine/`, run `npm run check`.
- No existing launcher is in the Friday repo. This replaces POC `runAgentItem` (`src/runner.ts:140-215`).
- The init-event field names (`plugins`, `plugin_errors`, `skills`, `mcp_servers`, `permissionMode`, `cwd`) and the `cc-plugin-` prefix come from probes on 2.1.346 and the SDK types. If a live run disagrees, the check fails loudly, and FRI-29's probe confirms them.
- The job snapshot is itself the plugin root, with `job.md` and `playbooks/` beside `skills/`. That layout was not probed (web research section 1). A load problem shows up in `plugin_errors`, which fails the run.
- Prompts reference job skills as `/friday-<key>:<skill>` and playbooks by their snapshot path. FRI-19 to FRI-22 can take that path from `{{job_dir}}`, a FRI-4 common placeholder filled from `PromptInput.jobDir`; the launcher also adds `job_dir` to the command-line values.

## Cross-plan notes
- FRI-7 (followed): one fresh `writeRunSettings` folder per run under `appSupportDir()/runs/<runKey>/settings`, `--settings` with `dontAsk`, the MCP key `friday`, and snapshot paths that pass the path rule.
- FRI-9 (followed): `lease` then `prepareFor(handle, parseMrRef(task.ref))`, `folder.path` as the cwd, the `workDir` and the record's `folder`, snapshots under `workRoot()`, and the agent env carries `GIT_CONFIG_GLOBAL=/dev/null` and `GIT_CONFIG_NOSYSTEM=1`.
- FRI-8 (followed): the snapshot `job.md` comes from the last-good `JobFile.text`. Skills and playbooks are copied from disk.
- FRI-4 (followed): the plugin manifest is generated only in the snapshot.
- FRI-4 (followed): FRI-4 provides `job_dir` as a common placeholder filled from `PromptInput.jobDir`. The launcher passes `jobDir: snap.dir` to `renderPrompt`, and FRI-17 must pass `jobDir` too (a missed call is a compile error).
- Ask: to FRI-11 and FRI-19 to FRI-22: prechecks store a job task's placeholder values with `recordFinding({ prompt: encodePromptValues(values) })`. The launcher renders the template at run start.
- Ask: to FRI-12: call `sweepRunFiles()` at engine start, and pass `signal` with the reason `'stop'`, `'cancelled'` or `'shutdown'`. Escalate on `HostNotAllowedError`, `TaskPromptValuesError`, `JobSnapshotError`, `JobVersionUnavailableError` and `AgentEnvError`. Pause new runs from `RunReport.usageLimit` (`resetsAt`, or one hour when it is null).
- Ask: to FRI-14: resolve `FRIDAY_RUN_BINDING` through `RunBindings.resolve`, build the gate context with `toGateContext`, call `markReported` after a successful `finish_task`, and supply `McpLaunch` (an absolute command).
- Ask: to FRI-17: reuse `buildClaudeArgs` (`mcpConfigPath: null`), `buildAgentEnv({ host: 'bartleby', claudeOAuthToken })`, `snapshotJob`, `StreamParser`, `checkInit` (`mcpServers: []`), `decideOutcome` and `applyOutcome`, with `reported` taken from the outbox finish entry.
- Ask: to FRI-20: pass the reviewer-skill snapshot through `RunExtras`. That skill's own `allowed-tools`, if any, would widen the run, so strip it in the snapshot or refuse it.
- Ask: to FRI-29: confirm the init field names, the `cc-plugin-` prefix and the snapshot-as-plugin layout on both hosts.

## Code Comment Guidelines
Avoid comments in code. Details around why code was written or what it does belong in the git commit, not in the source files. Comments which are absolutely vital (security warnings, "do not edit" notes, a `gitleaks:allow` suppression marker on a fixture value) may be included in the source files. So-called 'step comments', i.e. '// initialize connection', '// provide user name', etc. should never be placed in source files. Never reference a spec, plan, or decision-record ID in a code comment, such as '// per AC-3' or '// see D-10'. The ID means nothing to a reader without that document open, and that context belongs in the plan or the git commit, not the source file. This rule applies equally to test names and descriptions (`it('...')`, `describe('...')`). Name the behavior under test, never the criterion or plan ID.

## Revision 2026-12-13

- Review #3 part 1, directive 1: step 10 now calls `renderPrompt({ job, taskName, taskRef, mode, jobDir: snap.dir, values })` with no `job_dir` in `values`; step 8 keeps `job_dir: snap.dir` for the command lines. The FRI-4 cross-plan note now says FRI-4 provides `job_dir` as a common placeholder filled from `PromptInput.jobDir`.
- Review #3 part 1, directive 2: the "No bypass" test checks the bypass mode value as a whole word, case-sensitively, so the `disableBypassPermissionsMode` key FRI-7 now writes does not trip it.
