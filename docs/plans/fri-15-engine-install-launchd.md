# Implementation Plan: FRI-15 — Engine install, launchd service and `friday` command

## Executive Summary
This plan sets Friday's engine up to run on its own. One command, run from the Friday checkout, installs the engine as a background service in Mike's account. The service starts at login, restarts if it stops, and needs no admin rights. The plan also builds the `friday` command, which Mike uses to see the engine's state, pause, resume or stop it, start it when it is down, store his tokens, and connect his own Claude sessions to Friday. The proof of concept (POC) still runs beside v1 until v1 passes its tests. So before v1 takes over the `friday` name, the install checks that every part of the POC still reaches the POC, and sends POC-only commands on to the POC.

## Spec Context
02 FR-12 needs one launchd service in Mike's account that starts at login and is restarted when it exits. 02 FR-15 gives Mike Pause, Resume and Stop from the `friday` command. 02 FR-21 registers `friday mcp` at user scope. 01 Architectural Constraints forbid sudo on the Mac, and 01 FR-2 with D-18 keeps the POC running side by side until FRI-30.

Catalog item: FRI-15 — Engine install, launchd service and `friday` command
Specification section: 02 FR-12, FR-15 (command side), FR-21 (registration), Data Requirements (logs); 01 FR-2, Architectural Constraints; 03 FR-1 (token setup path)
Acceptance criteria addressed: 02 AC-6 — Pause and Stop (command side)

Constraints observed:
- 01 DO-NOT-6 (catalog): no token is written anywhere. `friday token setup` hands stdin to FRI-5's `runTokenSetup`, which stores into the Keychain and never prints the token. The plist and the launcher hold paths only. No env var in the plist carries a credential.
- 01 DO-NOT-8 (catalog): the install adds one user-scope MCP server, which adds tools and constrains nothing. It installs no hook, plugin, setting or permission rule for Mike's sessions. A test asserts the only `claude` calls are `mcp remove` and `mcp add` of the server `friday`.
- 01 DO-NOT-1 to DO-NOT-3: the command has no MR verbs. `stop` is the engine control (02 FR-15), never a GitLab call.
- 01 DO-NOT-4, DO-NOT-5: no agent is started here. The plist environment is `PATH`, `HOME` and `LANG` only, so no token reaches the engine through its environment either.
- 01 DO-NOT-7: no menu bar item. The POC's SwiftBar plugin is checked, never added to.
- 01 Architectural Constraints (no sudo): every `launchctl` call uses the `gui/<uid>` domain. Files go only under `~/Library/LaunchAgents`, `~/.local/bin` and the Friday folders. A test asserts no recorded command is `sudo` and no domain is `system`.

## Dependencies
- Blocked by: FRI-14 (`runMcpServer`, `engine/src/mcp/main.js` exists for Mac runs).
- Uses: FRI-1 (`runCommand`, `ExecResult`, `appSupportDir`, `logsDir`, `engineLogPath`, `ensureDir`, `tempRoot`, `createLogger`); FRI-2 (`callEngine`, `EngineUnreachableError`, `EngineApiError`, `EngineStatus`, `startFixtureServer`, `loadFixtures`, `apiSocketPath`, `schemaPath`); FRI-5 (`runTokenSetup`, `TokenKind`, `TokenSetupIo`); FRI-11 (`engine/src/main.ts`, exit 1 means restart); FRI-12 (`resolveClaudeBin`); FRI-13 (the `engine.` methods, `settings.get`).
- Blocks: FRI-29 (live runs need the installed engine).
- No new npm dependency.
- POC reference (paths relative to `mike_agentic_programming_system/plugins/friday/`): `src/launchd.ts:16` (XML escape), `:19-22` (explicit PATH list), `:24-50` (plist shape), `:52-79` (`gui/<uid>` bootstrap, bootout with a wait loop, print). `bin/friday:1-20` (launcher that resolves its own symlink). `src/cli.ts:262-271` (`friday setup` links `~/.local/bin/friday` to the POC). `src/paths.ts:14` (`FRIDAY_BIN`). `src/runner.ts:96-100` and `dist/src/runner.js:71-74` (POC agents get the POC bin folder first on `PATH`). `inbox/friday.1m.sh:13` (the SwiftBar plugin finds `friday` from its own location). The POC CLI's commands are listed at `src/cli.ts:84-363`.

## File Changes

### New Files
- `engine/src/cli/main.ts` — process entry for the `friday` command.
- `engine/src/cli/cli.ts` — `runCli`, argument routing, `CliDeps`, `CliIo`, exit codes.
- `engine/src/cli/engine-commands.ts` — `status`, `pause`, `resume`, `stop` and `formatStatus`.
- `engine/src/service/launchd.ts` — label, plist rendering, `launchctl` wrappers.
- `engine/src/service/launcher.ts` — `renderLauncher`, the POC forwarding rules.
- `engine/src/service/poc-audit.ts` — `auditPoc`, `repointPoc`.
- `engine/src/service/mcp-registration.ts` — `registerMcp`, `unregisterMcp`.
- `engine/src/service/install.ts` — `installService`, `uninstallService`, `startService`, `InstallRecord`, `ServiceDeps`, errors.
- Tests: `engine/test/service-launchd.test.ts`, `service-launcher.test.ts`, `service-poc-audit.test.ts`, `service-install.test.ts`, `cli.test.ts`; `engine/test/support/fake-system.ts`, `engine/test/support/fake-poc.ts`.

### Modified Files
- `engine/src/paths.ts` — add `installRecordPath()`, `engineStdoutLogPath()`, `engineStderrLogPath()`.
- `engine/test/paths.test.ts` — cases for the three helpers.
- `engine/package.json` — scripts `"friday": "node dist/src/cli/main.js"`, `"service:install": "npm run build && node dist/src/cli/main.js install"`, `"service:uninstall": "node dist/src/cli/main.js uninstall"`.

## Implementation Details

### Paths (`engine/src/paths.ts` additions)

```typescript
export function installRecordPath(): string;     // appSupportDir()/install.json
export function engineStdoutLogPath(): string;   // logsDir()/engine.stdout.log
export function engineStderrLogPath(): string;   // logsDir()/engine.stderr.log
```

Log locations after install, all in `~/Library/Logs/Friday/`: `engine.log` (FRI-1's logger), `mcp.log` (FRI-14), and `engine.stdout.log` and `engine.stderr.log`, which launchd fills. The last two catch `main.ts`'s pre-logger line and Node crash traces. `~/Library/LaunchAgents` and `~/.local/bin` are not engine paths. They come from `ServiceDeps.home`, so tests use a temp home.

### Service deps and record (`engine/src/service/install.ts`)

```typescript
export interface ServiceDeps {
  home: string;                         // os.homedir()
  uid: number;                          // os.userInfo().uid
  nodePath: string;                     // process.execPath
  nodeVersion: string;                  // process.versions.node
  repoRoot: string;                     // fileURLToPath(new URL('../../../../', import.meta.url))
  claudeBin: string | null;             // resolveClaudeBin()
  run: (cmd: string, args: readonly string[], opts?: ExecOptions) => Promise<ExecResult>;   // runCommand
  call: typeof callEngine;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
  out: (line: string) => void;
}
export function defaultServiceDeps(out: (line: string) => void): ServiceDeps;

export interface InstallRecord {
  version: 1; label: string; plist: string; node: string; repo_root: string;
  command: string;                      // <home>/.local/bin/friday
  poc_bin: string | null;               // the POC launcher the command forwards to
  path_env: string; installed_at: string;
}
export function readInstallRecord(): InstallRecord | null;   // a malformed file throws InstallRecordError naming the path

export class InstallPreflightError extends Error {}   // names the failed check
export class PocAuditError extends Error {}           // lists each blocking entry
export class CommandNameTakenError extends Error {}   // names the file and what it is
export class LaunchctlError extends Error {}          // command, exit code, stderr
export class NotInstalledError extends Error {}
export class InstallRecordError extends Error {}

export interface InstallResult { record: InstallRecord; audit: PocAudit; status: EngineStatus | null }
export async function installService(d: ServiceDeps): Promise<InstallResult>;
export async function uninstallService(d: ServiceDeps): Promise<void>;
export async function startService(d: ServiceDeps): Promise<EngineStatus>;
export const ENGINE_START_WAIT_MS = 20_000;
```

`repoRoot` is four levels above `engine/dist/src/service/install.js`, the same rule as FRI-2's `schema.ts`. The engine therefore always runs from the checkout that ran the install (FRI-2's ask).

### Install sequence (`installService`)

1. Preflight. Each failure throws `InstallPreflightError` naming the check, and nothing has been written yet:
   - `process.platform === 'darwin'`, and `uid !== 0`.
   - `nodeVersion` satisfies `>=22.23.2 <23`, the `engines` range. `nodePath` is absolute and not under `/shims/`.
   - These exist: `<repo>/engine/dist/src/main.js`, `<repo>/engine/dist/src/mcp/main.js`, `<repo>/engine/dist/src/cli/main.js` and `schemaPath()`.
   - `claudeBin` is not null. The message reads "Claude Code was not found on PATH; install it, then run friday install again."
   - `repoRoot` and `home` contain no `'` or newline, because the launcher quotes them.
2. `audit = await auditPoc(d)`. If `audit.blocking` is non-empty, throw `PocAuditError` and change nothing.
3. Check the command name at `<home>/.local/bin/friday`, with `lstat`. Each of these is allowed: no file; a symlink whose real path is `audit.pocBin`; or a regular file whose second line is `LAUNCHER_MARKER`. Anything else throws `CommandNameTakenError` and changes nothing.
4. `ensureDir(logsDir())`. Create `<home>/Library/LaunchAgents` with mode `0o755` if it is missing. Write the plist atomically (temp file plus `rename`, mode `0o644`). Then `plutil -lint <file>`, which must exit 0.
5. `await bootout(d, LABEL)`, then `await bootstrap(d, plistFile)`.
6. `await repointPoc(d, audit)`.
7. Write the launcher atomically to `<home>/.local/bin/friday` with mode `0o755`, replacing the POC symlink. The `rename` replaces the link itself, not its target.
8. `await registerMcp(d, commandPath)`.
9. Write `InstallRecord` to `installRecordPath()` with mode `0o600`.
10. Wait for the engine: call `engine.status` every 500 ms with `timeoutMs: 2000` until it answers or `ENGINE_START_WAIT_MS` passes. On success, `status` holds the answer. On timeout, `status` is null. The CLI then prints "The engine did not answer within 20 s. See <engine.stderr.log>." and exits 1. The install stays in place so Mike can read the log.

A failure in steps 5 to 9 is thrown as is, and the steps already done stay done. Running the install again is safe, because every step either replaces or no-ops. The thrown message ends with "Run friday install again after fixing this." A partial rollback could itself fail halfway, so the plan does not attempt one.

Running the install again also serves as a restart after `git pull` and a rebuild, because step 5 boots the service out and back in.

### launchd (`engine/src/service/launchd.ts`)

```typescript
export const LABEL = 'com.gravitycar.friday.engine';   // outside the POC's com.mike.friday.*
export const THROTTLE_INTERVAL_S = 30;
export const EXIT_TIMEOUT_S = 30;
export function plistPath(home: string): string;        // <home>/Library/LaunchAgents/<LABEL>.plist
export function domain(uid: number): string;            // gui/<uid>
export function servicePath(home: string, nodePath: string, claudeBin: string): string;
export interface PlistInput { nodePath: string; repoRoot: string; home: string; pathEnv: string }
export function renderPlist(p: PlistInput): string;
export interface ServiceState { loaded: boolean; pid: number | null; lastExit: number | null }
export async function serviceState(d: Pick<ServiceDeps, 'run' | 'uid'>): Promise<ServiceState>;
export async function bootstrap(d: ServiceDeps, plist: string): Promise<void>;
export async function bootout(d: ServiceDeps, label: string): Promise<void>;
export async function kickstart(d: ServiceDeps): Promise<void>;
```

`servicePath` is these folders in order, with duplicates removed: `dirname(nodePath)`, `dirname(claudeBin)` (the PATH entry, not the real path, so Claude updates keep working), `<home>/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin`, `/bin`, `/usr/sbin`, `/sbin`. It contains no asdf shims folder, because shims resolve the Node version from the working folder. FRI-12's `resolveClaudeBin` finds `claude` on this PATH. `git` and `ssh` are in `/usr/bin`.

`renderPlist` escapes every value with the POC's XML escape (`launchd.ts:16`):

```xml
<key>Label</key><string>com.gravitycar.friday.engine</string>
<key>ProgramArguments</key><array><string>{nodePath}</string><string>{repoRoot}/engine/dist/src/main.js</string></array>
<key>WorkingDirectory</key><string>{repoRoot}/engine</string>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><true/>
<key>ThrottleInterval</key><integer>30</integer>
<key>ExitTimeOut</key><integer>30</integer>
<key>ProcessType</key><string>Standard</string>
<key>EnvironmentVariables</key><dict>
  <key>PATH</key><string>{pathEnv}</string><key>HOME</key><string>{home}</string><key>LANG</key><string>en_US.UTF-8</string>
</dict>
<key>StandardOutPath</key><string>{engineStdoutLogPath()}</string>
<key>StandardErrorPath</key><string>{engineStderrLogPath()}</string>
```

- `KeepAlive` true with `RunAtLoad` gives 02 FR-12: the engine starts at login and launchd restarts it whenever it exits. FRI-11 exits 1 on a crash or a lock conflict. `ThrottleInterval` 30 keeps a crash loop to one try every 30 s (FRI-11's ask).
- `ExitTimeOut` 30 gives FRI-12's shutdown time to end runs. Each run gets SIGTERM, then SIGKILL after 5 s.
- `ProcessType` is `Standard`, not the POC's `Background`. `Background` throttles I/O and CPU for the engine and for every agent it starts.
- The plist sets no `FRIDAY_ROOT` and no token.

The `launchctl` wrappers call `d.run('/bin/launchctl', …, { timeoutMs: 15_000 })`:
- `bootstrap`: `bootstrap gui/<uid> <plist>`. A non-zero exit throws `LaunchctlError`.
- `bootout`: `bootout gui/<uid>/<label>`. Exit 0, or exit 3 or 113 (not loaded), is accepted. Any other code throws. Then it polls `print` every 100 ms, up to 5 s, until the service is gone, as the POC does (`launchd.ts:66-70`). It throws if the service is still loaded after that.
- `kickstart`: `kickstart gui/<uid>/<label>`, with no `-k`, so a running engine is left alone.
- `serviceState`: `print gui/<uid>/<label>`. A non-zero exit means not loaded. Otherwise it reads `pid = N` and `last exit code = N` from the output. If either line is missing, that field is null. This is a deliberate silent default:
  - The `print` output format is not a stable interface.
  - The two fields are only shown by `friday status`. No decision depends on them.
  - `loaded` comes from the exit code, which is reliable.

### Launcher and POC forwarding (`engine/src/service/launcher.ts`)

```typescript
export const LAUNCHER_MARKER = '# Written by friday install. Do not edit; run friday install again.';
export const POC_ONLY_COMMANDS = ['run', 'list', 'mode', 'schedule', 'inbox', 'escalate', 'settle',
  'setup', 'precheck', 'gl', 'sc', 'qw', 'act'] as const;           // POC src/cli.ts:84-363
export const SHARED_COMMANDS = ['status', 'pause', 'resume'] as const;
export interface LauncherInput { nodePath: string; cliPath: string; pocBin: string | null }
export function renderLauncher(i: LauncherInput): string;
export function shq(s: string): string;     // POC qw.ts:20 quoting
```

The launcher is a `/bin/sh` script, so forwarding keeps stdin, stdout, the TTY and the exit code exactly. A Node wrapper could not, because FRI-1's `exec.ts` pipes stdio. With a POC, the script is:

```sh
#!/bin/sh
# Written by friday install. Do not edit; run friday install again.
POC='<pocBin>'
poc() { [ -x "$POC" ] || { echo "The Friday POC is no longer at $POC." >&2; exit 1; }; exec "$POC" "$@"; }
[ -n "$FRIDAY_PROCESS" ] && poc "$@"
case "$1" in
  poc) shift; poc "$@" ;;
  run|list|mode|schedule|inbox|escalate|settle|setup|precheck|gl|sc|qw|act) poc "$@" ;;
  status|pause|resume) [ "$#" -gt 1 ] && poc "$@" ;;
esac
exec '<nodePath>' '<cliPath>' "$@"
```

- POC agents always carry `FRIDAY_PROCESS` (`runner.ts:246`). Any `friday` they call, including one through Mike's PATH in a resumed POC session, reaches the POC.
- POC-only commands go to the POC. These are what POC prompts and the POC's Claude skill use: `act`, `gl`, `settle`, `escalate` and `inbox`.
- `status`, `pause` and `resume` belong to v1 when bare. They go to the POC when they carry arguments, such as `status pipeline-watch`, `pause --all` or `resume 12`. v1's forms take none.
- `friday poc …` always reaches the POC.
- With `pocBin` null (no POC found, or after FRI-30), the script is only the marker line and the final `exec`.
- `cliPath` is `<repo>/engine/dist/src/cli/main.js`. Each path is quoted with `shq`.

### POC audit (`engine/src/service/poc-audit.ts`)

```typescript
export const DEFAULT_POC_BIN = '~/projects/mike_agentic_programming_system/plugins/friday/bin/friday';
export type PocEntryKind = 'launchd' | 'agent-env' | 'swiftbar' | 'path';
export type PocEntryStatus = 'reaches-poc' | 'repoint' | 'forwarded' | 'not-built' | 'unconfirmed';
export interface PocEntry { kind: PocEntryKind; where: string; status: PocEntryStatus; detail: string }
export interface PocAudit { pocBin: string | null; entries: PocEntry[]; blocking: PocEntry[] }
export async function auditPoc(d: ServiceDeps): Promise<PocAudit>;    // read-only
export async function repointPoc(d: ServiceDeps, a: PocAudit): Promise<void>;
```

Finding `pocBin`, in order:
1. `<home>/.local/bin/friday` is a symlink whose real path ends in `/plugins/friday/bin/friday`.
2. The install record's `poc_bin`, when the command is already the v1 launcher.
3. `DEFAULT_POC_BIN` expanded, if it exists.
4. Otherwise null. Then there are no entries and nothing blocks.

`pocDir = dirname(dirname(realpath(pocBin)))`. The entries are:

| Kind | Where | Rule |
|---|---|---|
| `launchd` | each `<home>/Library/LaunchAgents/com.mike.friday.*.plist` | Read it with `plutil -convert json -o - <file>`. If the real path of `ProgramArguments[0]` is `pocBin` → `reaches-poc`. If it is `friday`, or resolves to `<home>/.local/bin/friday` → `repoint`. Anything else, or an unreadable plist → `unconfirmed` |
| `agent-env` | `<pocDir>/dist/src/runner.js` | `/PATH:\s*`\$\{binDir\}:/` matches, and `<pocDir>/dist/src/paths.js` matches `/FRIDAY_BIN = path\.join\(PLUGIN_DIR, 'bin', 'friday'\)/` → `reaches-poc`. No `dist/` → `not-built` (the POC cannot run, so nothing to protect). Otherwise → `unconfirmed` |
| `swiftbar` | each file in the folder from `defaults read com.ameba.SwiftBar PluginDirectory` (non-zero exit → no entries) | Files whose text contains `friday`. Real path is `<pocDir>/inbox/friday.1m.sh`, and the text holds the self-locating line from `friday.1m.sh:13` → `reaches-poc`. Any other Friday-mentioning plugin → `unconfirmed`, because a foreign script is not rewritten |
| `path` | Mike's PATH callers: resumed POC sessions, the POC's Claude skill, Mike's shell | Always `forwarded`, by the launcher rules |

`blocking` holds the `unconfirmed` entries. `repointPoc` handles each `repoint` entry. It runs `plutil -replace ProgramArguments.0 -string <pocBin> <file>`. If the job was loaded (`serviceState` for its label), it then runs `bootout` and `bootstrap` so the change applies. On the probe date no POC launchd job is installed, and the SwiftBar folder holds only the POC link. The audit still runs at install time, because that state can change before then.

### MCP registration (`engine/src/service/mcp-registration.ts`)

```typescript
export const MCP_SERVER_NAME = 'friday';
export async function registerMcp(d: ServiceDeps, commandPath: string): Promise<void>;
export async function unregisterMcp(d: ServiceDeps): Promise<void>;
```

- `unregisterMcp`: `<claudeBin> mcp remove --scope user friday`. A non-zero exit whose output matches `/no .*mcp server.*found|not found/i` is accepted. Any other failure throws.
- `registerMcp`: `unregisterMcp`, then `<claudeBin> mcp add --scope user friday -- <commandPath> mcp`. A non-zero exit throws with the stderr text. Re-registering replaces any older entry.
- The registered command is the launcher with `mcp`, so the name is `friday mcp` (02 FR-21, FRI-14's ask).

### Uninstall and start

`uninstallService`:
1. `bootout`, then remove the plist (ignoring `ENOENT`).
2. `unregisterMcp`.
3. If the command file is the v1 launcher (`LAUNCHER_MARKER`): restore the symlink to `record.poc_bin` when that file still exists, else remove the command file.
4. Remove the install record.

The store, the logs, the Keychain items and any repointed POC plists stay as they are. A repointed plist is still correct. Without a record, uninstall still boots out `LABEL` and removes the plist and the MCP entry. It does not touch a command file without the marker.

`startService`:
- If `engine.status` already answers, return it. The CLI then adds "Already running."
- No plist → `NotInstalledError`, "Friday's engine is not installed. Run npm run service:install in <checkout>/engine."
- Loaded → `kickstart`. Not loaded → `bootstrap(plist)`.
- Then wait as in install step 10. A timeout throws an error that names `engine.stderr.log`.

### The command (`engine/src/cli/cli.ts`, `engine-commands.ts`, `main.ts`)

```typescript
export interface CliIo {
  stdin: NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?(on: boolean): void };
  stdout: NodeJS.WritableStream; stderr: NodeJS.WritableStream;
}
export interface CliDeps {
  io: CliIo; env: NodeJS.ProcessEnv;
  call: typeof callEngine; socketPath?: string;
  service: () => ServiceDeps;
  tokenSetup: typeof runTokenSetup; mcp: typeof runMcpServer;
}
export const EXIT = { ok: 0, failed: 1, usage: 2, notRunning: 3 } as const;
export async function runCli(argv: readonly string[], deps: CliDeps): Promise<number>;
export function formatStatus(s: EngineStatus, svc: ServiceState | null, settingsProblem: string | null): string[];
```

`main.ts`: `process.exitCode = await runCli(process.argv.slice(2), defaultCliDeps())`. FRI-1 forbids `console`, so all output is written to `io.stdout` and `io.stderr`.

| Command | Behavior |
|---|---|
| `friday status [--json]` | `engine.status`. Also calls `settings.get`, and an `EngineApiError` there becomes the line "Engine settings: <message>". Also shows `serviceState`. `--json` prints the `EngineStatus` as is. Unreachable → "Friday's engine is not running." plus the service state and the log folder, and exit 3 |
| `friday pause` / `resume` / `stop` | `engine.pause` / `engine.resume` / `engine.stop`, then print `formatStatus`. `stop` first prints "Stopping ends every running agent; their tasks go to Friday Needs Me." and then calls `callEngine('engine.stop', {}, { timeoutMs: 30_000 })`, because FRI-12's `controls.stop()` waits up to 15 s and `callEngine`'s 10 s default would report a stopping engine as not running. The command takes no confirmation, because typing `stop` is explicit; the app asks (04 FR-11). Unreachable → exit 3 |
| `friday start` | `startService`. Prints the status. When the state is `stopped` or `paused`, adds "Run friday resume to start work again." |
| `friday token setup gitlab\|shortcut` | `tokenSetup(kind, { input: io.stdin, output: io.stdout })` (FRI-5's ask). Any other kind → usage, exit 2 |
| `friday mcp` | If `env.FRIDAY_RUN_BINDING` is non-empty → stderr "friday mcp is for Mike's own sessions. Friday's runs use their own bound server.", exit 2. Otherwise `await mcp()` (unbound, FRI-14's ask), exit 0 when stdin closes. Nothing else is written to stdout |
| `friday install` | Refuses while `env.FRIDAY_ROOT` is set (exit 2), because the service would use other folders than the command. Otherwise `installService`, and prints each audit entry, the plist, the command path and the status |
| `friday uninstall` | `uninstallService` |
| `friday help`, no arguments | Usage text listing the commands, `friday poc …`, and the forwarded POC commands |
| anything else | "Unknown command <x>." plus usage, exit 2 |

`formatStatus` prints lines like these:
- "Friday engine: running", "paused", "stopped", or "paused for usage until <local time>"
- "Needs you: 3"
- "Running agents: Mac 1, Bartleby 0"
- "Controls: pause, stop"
- "Service: com.gravitycar.friday.engine, pid 4211"
- "Logs: ~/Library/Logs/Friday"

Errors map to exit codes:
- `EngineUnreachableError` → 3, "Friday's engine is not running. Start it with friday start."
- `EngineApiError` → 1, with its message.
- `EngineProtocolError` and the service errors → 1, with their message.
- Anything else is rethrown, so Node prints the stack and exits 1. An unknown failure is never folded into a friendly line.

## Error Handling
- Not macOS, running as root, wrong Node version, a missing build, or no `claude` → `InstallPreflightError`, and nothing is written.
- An unconfirmed POC entry → `PocAuditError` listing each entry, and nothing is written.
- `~/.local/bin/friday` is something unknown → `CommandNameTakenError`, and nothing is written.
- `plutil -lint` fails, or `launchctl` exits with an unexpected code → `LaunchctlError` naming the command, the code and stderr.
- The engine does not answer within 20 s after install or start → exit 1 with the stderr log path. The service stays installed.
- `friday mcp` with a run binding in the environment → refused, exit 2.
- The forwarded POC is gone → the launcher prints "The Friday POC is no longer at …", exit 1.
- The single silent default is `serviceState`'s missing `pid` or exit code, justified above.

## Unit Test Specifications
All tests use `node:test` and `node:assert/strict` under `tempRoot()`. Names describe behavior and carry no IDs.

`test/support/fake-system.ts` provides `FakeSystem`, with `run` recording each `{ cmd, args }`. Rules script the answers for `/bin/launchctl`, `plutil`, `defaults` and `claude`, and an unscripted command fails the test. A loaded-label set makes `print` and `bootout` behave like launchd. It also has a `call` stub for `engine.status`. `test/support/fake-poc.ts` builds a temp home with a POC tree (`plugins/friday/bin/friday`, `dist/src/runner.js` and `paths.js` with the real lines, `inbox/friday.1m.sh`) and `~/.local/bin/friday` linked to it.

### launchd (`service-launchd.test.ts`)
| Case | Expected |
|---|---|
| Plist keys | parsed with `plutil -convert json` (real `plutil`, macOS only): `RunAtLoad` and `KeepAlive` true, `ThrottleInterval` 30, `ProgramArguments` = node and `<repo>/engine/dist/src/main.js`, `WorkingDirectory` `<repo>/engine`, logs under `logsDir()` |
| Label is apart from the POC | `LABEL` does not start with `com.mike.friday.` |
| Explicit PATH | node's and claude's folders first, no `shims`, no duplicates, ends in `/usr/bin:/bin:/usr/sbin:/sbin` |
| Environment holds no secret | `EnvironmentVariables` keys are exactly `PATH`, `HOME` and `LANG` |
| Escaping | a repo path with `&` renders `&amp;` and `plutil -lint` passes |
| Bootout waits | the fake stays loaded for three `print` calls → `bootout` resolves after the fourth |
| Bootout not loaded | exit 113 → resolves |
| User domain only | every recorded `launchctl` call uses `gui/<uid>`, and no call is `sudo` |

### Launcher (`service-launcher.test.ts`)
Render with `nodePath = process.execPath` and a stub CLI that prints `v1 <argv JSON>`. The POC is a stub script that prints `poc <args>`. Run the result with `runCommand('/bin/sh', [file, …])`.

| Args, env | Output |
|---|---|
| `act reply --mr 5` | `poc act reply --mr 5` |
| `status` | `v1 ["status"]` |
| `status pipeline-watch` | `poc status pipeline-watch` |
| `pause --all` / `pause` | POC / v1 |
| `resume 12` / `resume` | POC / v1 |
| `FRIDAY_PROCESS=pipeline-watch`, `status` | POC |
| `poc inbox` | `poc inbox` |
| `mcp` | v1 |
| argument `"a b"` | arrives as one argument |
| no POC configured, `act` | `v1 ["act"]` |
| POC stub deleted, `act` | exit 1, "The Friday POC is no longer at" |
| exit code | POC stub exits 7 → launcher exits 7 |

### POC audit (`service-poc-audit.test.ts`)
| Case | Expected |
|---|---|
| Healthy POC | `pocBin` found from the symlink; `agent-env` and `swiftbar` are `reaches-poc`; `path` is `forwarded`; `blocking` is empty |
| Plist with absolute POC bin | `reaches-poc` |
| Plist calling bare `friday` | `repoint`; `repointPoc` runs `plutil -replace ProgramArguments.0 -string <pocBin>`, then bootout and bootstrap when loaded |
| Plist with another program | `unconfirmed`, blocking |
| Runner without the PATH prefix | `agent-env` `unconfirmed` |
| No `dist/` | `not-built`, not blocking |
| Foreign SwiftBar script mentioning friday | `unconfirmed` |
| No SwiftBar setting | no swiftbar entries |
| No POC anywhere | `pocBin` null, no entries |
| Read-only | `auditPoc` records no writing command and changes no file |

### Install (`service-install.test.ts`)
| Case | Expected |
|---|---|
| Fresh install | plist written; bootout then bootstrap; launcher replaces the symlink and forwards to the POC; `claude mcp remove` then `add --scope user friday -- <home>/.local/bin/friday mcp`; record written with `poc_bin`; status returned |
| Order | the audit and the name check run before any write; repoint runs before the launcher replaces the link |
| Blocking audit | `PocAuditError`; no plist, the link is unchanged, no `claude` call |
| Unknown command file | a regular file without the marker → `CommandNameTakenError`; nothing written |
| Reinstall | the second run succeeds; `poc_bin` is kept from the record |
| Preflight | root uid, Node 20, missing `dist/src/main.js`, `claudeBin` null → each gives `InstallPreflightError` naming the check |
| Engine silent | `call` always unreachable → `status` null after 20 s on the fake sleep |
| Only MCP touched in Claude | the recorded `claude` calls are exactly one `mcp remove` and one `mcp add` |
| Uninstall | bootout, plist gone, MCP removed, the link points at the POC again, record gone; the database file is untouched |
| Uninstall leaves foreign file | a command file without the marker stays |
| Start when down | not loaded → `bootstrap`; loaded → `kickstart`; no plist → `NotInstalledError` |

### Command (`cli.test.ts`)
Run against FRI-2's `startFixtureServer` on `apiSocketPath()`, with buffered `CliIo`.

| Case | Expected |
|---|---|
| Status | the `engine.status/running.json` result → "Friday engine: running", "Needs you:" line, exit 0 |
| Usage pause | `paused-usage.json` → "paused for usage until" a local time |
| Pause | sends `engine.pause`; prints the new state; exit 0 |
| Stop | sends `engine.stop` with `timeoutMs: 30_000`; prints the warning line, then the state |
| Slow stop | a fixture server answers `engine.stop` after 12 s on a fake timer → the command succeeds, prints the state, exit 0 (not "not running") |
| Resume | sends `engine.resume` |
| Not running | no server → "Friday's engine is not running.", exit 3 |
| Refusal | the server answers `not_allowed` → its message, exit 1 |
| JSON | `status --json` prints JSON that passes `checkResult('engine.status', …)` |
| Token setup | the injected `tokenSetup` receives `'gitlab'` and the CLI's stdin and stdout; `token setup github` → exit 2 |
| MCP unbound | the injected `mcp` is called with no binding; stdout stays empty |
| MCP refuses a binding | `FRIDAY_RUN_BINDING` set → exit 2, `mcp` not called |
| Install under a test root | `FRIDAY_ROOT` set → exit 2 |
| Unknown command | exit 2 with usage |

### Key scenario: pause and stop from the command
Setup: FRI-13's `testApi()` engine with a `FakeLauncher` holding one running Mac task, and `CliDeps.call` pointed at its socket.
Action: `friday pause`, then `friday stop`, then `friday status`.
Expected: after `pause`, the running task is still running and no new task starts. After `stop`, the task is `needs feedback` with "Stopped by Mike.". `status` prints "stopped" and "Controls: resume". After the engine is restarted on the same store, `status` still prints "stopped".

### Key scenario: taking over the name keeps the POC working
Setup: the fake POC home, with one POC plist calling bare `friday`.
Action: `installService`, then run the new launcher with `act retry-job` and with `FRIDAY_PROCESS=pipeline-watch status`.
Expected: the plist's `ProgramArguments[0]` is the POC's absolute bin, and both launcher calls reach the POC stub. `friday status` with no POC environment reaches v1.

## Notes
- Commit and MR title: `feat(engine): install the engine as a launchd service with the friday command`.
- Build check: from `engine/`, `npm run check`. A manual first install is `npm run service:install` from `engine/` under the asdf Node pin.
- No install, CLI or launchd code exists in the Friday repo yet. The launchd wrappers follow the POC's `launchd.ts`, made asynchronous through FRI-1's `exec.ts`.
- `npm test` cleans `engine/dist/`, which a running engine was started from. Node has already loaded its modules, but a restart in that window fails until the build finishes, and launchd retries every 30 s. Mac runs also need `dist/src/mcp/main.js`. The safest course is to develop Friday in a separate worktree, as 06 RISK-1 already suggests. Settings' `checkout_path` only chooses where the job folders are read. The engine's code always runs from the install checkout.
- Log rotation is not built. Engine log volume is a few lines per cycle (FRI-1). The launchd stdout and stderr files only hold crash output.
- Upgrading Node or moving the checkout makes the plist and launcher stale. Run `friday install` again.
- No secret is needed, so no secret mechanism is introduced.

## Cross-plan notes
- FRI-2 (followed): `status`, `pause`, `resume` and `stop` use `callEngine`. The engine runs from the repo checkout: `ProgramArguments` points at `<repo>/engine/dist/src/main.js`, and `repoRoot` uses the four-levels-up rule.
- FRI-5 (followed): `friday token setup gitlab|shortcut` calls `runTokenSetup(kind, { input, output })` with the process's stdin and stdout.
- FRI-11 (followed): launchd runs `node <checkout>/engine/dist/src/main.js` with `KeepAlive`, so an exit 1 restarts it. `ThrottleInterval` is 30. Extension: `ExitTimeOut` 30, for FRI-12's shutdown.
- FRI-12 (followed): the plist PATH contains the folder of the `claude` that `resolveClaudeBin()` finds, so the engine's launcher is set up.
- FRI-13 (followed): the commands call the `engine.` methods, and `EngineUnreachableError` means not running. Interpretation: `friday status` shows only what the contract exposes, plus a `settings.get` error. A Mac workspace problem (FRI-12) is visible in `engine.log` only, because `EngineStatus` has no field for it.
- FRI-14 (followed): `friday mcp` calls `runMcpServer()` unbound, refuses when `FRIDAY_RUN_BINDING` is set, and is registered at user scope as `friday`.
- Interpretation for Mike (catalog "repoints any that resolves `friday` through Mike's PATH"): static entry points (POC plists) are rewritten to the POC's absolute path. Dynamic ones (resumed POC sessions, the POC's Claude skill, Mike's shell) cannot be rewritten, so the v1 launcher forwards POC commands and any POC-agent call to the POC. Bare `friday status`, `pause` and `resume` now reach v1, and `friday poc …` reaches the POC.
- Ask: to FRI-25: Start Engine runs `<command> start`, with `command` taken from `installRecordPath()`'s `InstallRecord`, and treats a non-zero exit as a failure, showing its stderr. The launchd logic then stays in one place.
- Ask: to FRI-29: install with `npm run service:install` before the live runs, and record the printed POC audit in the runbook.
- Ask: to FRI-30: after the POC is removed, run `friday install` again, so the launcher loses its POC block. The retirement check should confirm that `~/.local/bin/friday` names no POC path and that no `com.mike.friday.*` plist remains.

## Code Comment Guidelines
Avoid comments in code. Details around why code was written or what it does belong in the git commit, not in the source files. Comments which are absolutely vital (security warnings, "do not edit" notes, a `gitleaks:allow` suppression marker on a fixture value) may be included in the source files. So-called 'step comments', i.e. '// initialize connection', '// provide user name', etc. should never be placed in source files. Never reference a spec, plan, or decision-record ID in a code comment, such as '// per AC-3' or '// see D-10'. The ID means nothing to a reader without that document open, and that context belongs in the plan or the git commit, not the source file. This rule applies equally to test names and descriptions (`it('...')`, `describe('...')`). Name the behavior under test, never the criterion or plan ID. The launcher's marker line is a vital "do not edit" note and stays.

## Revision 2026-12-13

- Review #3 part 1, directive 6: `friday stop` calls `callEngine('engine.stop', {}, { timeoutMs: 30_000 })`, so a Stop that takes up to FRI-12's 15 s is not reported as "not running" (exit 3). This matches FRI-25's 25 s app timeout. Added the "Slow stop" `cli.test.ts` row (fixture answers after 12 s on a fake timer → success).
