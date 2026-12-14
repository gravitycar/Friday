# Implementation Plan: FRI-7 — Permission profiles, run settings and merge guard

## Executive Summary
Every Friday agent run gets a written rulebook that says what it may and may not do. This plan builds the two fixed rulebooks (one for read-only review work on the Mac, one for build work on Bartleby). It also builds the code that turns a rulebook into the settings file for one run, then checks that file before the run starts. It moves the POC's "never merge" guard into Friday. The guard is attached only to Friday's own runs, never to Mike's own Claude sessions. The guard also gains checks that stop the Mac's "read-only" git commands from reading or writing files outside the review folder.

## Spec Context
03 FR-4 to FR-7 define the profiles and exact command lines. FR-10 and FR-10a define the merge guard as a second layer attached through each run's settings file (D-6, D-25, D-26). D-27 lets `mac-reader` read the run's read-only copies of the job folder and reviewer skill. FRI-10 consumes this item's output when it builds the `claude -p` command. FRI-16 and FRI-17 install it on Bartleby.

Catalog item: FRI-7 — Permission profiles, run settings and merge guard
Specification section: 03 FR-4, FR-5, FR-6, FR-7, FR-10, FR-10a; D-6, D-25, D-26, D-27
Acceptance criteria addressed: 03 AC-2 (rules), 03 AC-3 (rules), 03 AC-6 (guard part). The live probes are FRI-29's.

Constraints observed:
- 01 DO-NOT-1, DO-NOT-2, DO-NOT-3: the guard's always-on rule set refuses merge, auto-merge, approve and close command lines in every run, under both profiles.
- 01 DO-NOT-4: the generated settings set `defaultMode: "dontAsk"` and `disableBypassPermissionsMode: "disable"`. The validator refuses any other mode and requires the disable value. No code here names a bypass mode value; FRI-1's scan lets the `disableBypassPermissionsMode` key through.
- 01 DO-NOT-8 and 03 FR-10a: the guard is attached only through a per-run settings file in a per-run folder. No `hooks.json`, no plugin and nothing under `~/.claude` is written. A repo test checks this.
- 06 DO-NOT-1: profiles and command lines come only from FRI-4's registry (`jobDefinition(key).hosts[host]`). `job.md` cannot reach any input here.

## Dependencies
- **Blocked by**: FRI-4 (`ProfileName`, `HostRunSpec`, `CommandLineTemplate`, `jobDefinition`). Also uses FRI-1 (`engine/` layout, `exec.ts`, `tempRoot()`, repo scan and allowlist) and FRI-2's `Host`.
- **Blocks**: FRI-10 (Mac launcher), FRI-16 (guard and node on Bartleby), FRI-17 (Bartleby run files).
- **POC reused**: `hooks/merge-guard.mjs:15-70` (rules, ported to TS), `:72-76` (`branchIn`), `:78-99` (hook I/O), `hooks/merge-guard.sh:7-20` (fail-closed wrapper idea), `test/merge-guard.test.mjs:10-100` (all 7 tests, ported). `hooks/hooks.json:1-12` is not carried over. It is the global plugin attachment that D-26 removes.
- **POC changed**: the `FRIDAY_AGENT` switch (`merge-guard.mjs:90`) and the fail-open branch for Mike's own sessions (`merge-guard.sh:15-20`) are removed. The guard always runs as a Friday agent. The history-rewrite rule (`merge-guard.mjs:55-60`) applies to `mac-reader` only. Messages that mention `friday act` or `friday gl` (`:50`, `:65`, `:67`) are reworded for MCP tools.

## File Changes

### New Files
- `engine/src/guard/merge-guard.ts` — the guard. It imports only `node:` built-ins, so its compiled output runs standalone when copied.
- `engine/src/permissions/profiles.ts` — the profile rule builders
- `engine/src/permissions/command-lines.ts` — expansion of exact command lines and the no-wildcard check
- `engine/src/permissions/run-settings.ts` — builds the run files, writes them and validates them
- `engine/src/permissions/errors.ts` — error classes
- `engine/src/permissions/index.ts` — re-exports
- Tests: `engine/test/merge-guard.test.ts`, `engine/test/merge-guard-hook.test.ts`, `engine/test/permissions-profiles.test.ts`, `engine/test/permissions-command-lines.test.ts`, `engine/test/run-settings.test.ts`, `engine/test/no-global-guard.test.ts`

### Modified Files
- `engine/test/support/repo-scan-allowlist.ts` — add exact-path entries for `engine/src/guard/merge-guard.ts` and `engine/test/merge-guard.test.ts`. Each entry lists only the rules that file trips (from `gitlab-merge`, `gitlab-approve`, `gitlab-close`). The scan's stale-entry check makes the list exact.

## Implementation Details

### Merge guard (`engine/src/guard/merge-guard.ts`)

```typescript
export type GuardProfile = 'mac-reader' | 'bartleby-builder';
export interface GuardConfig {
  version: 1;
  profile: GuardProfile;
  workDir: string;                    // realpath of the worktree or clone
  readRoots: readonly string[];       // realpaths: workDir plus the run's read-only copies
  exactCommands: readonly string[];   // expanded exact lines
  defaultBranches: readonly string[]; // ['master', 'main', 'develop'] ∪ the repo's default branch
}
export interface HookInput { tool_name?: string; tool_input?: Record<string, unknown>; cwd?: string }
export interface CheckContext { currentBranch?: () => string | null }

export function checkAlwaysOn(command: string, cfg: Pick<GuardConfig,'defaultBranches'>, ctx?: CheckContext): string | null;
export function checkAgent(command: string): string | null;
export function checkHistory(command: string): string | null;
export function tokenizeSimple(command: string): { tokens: string[] } | { refused: string };
export function checkReaderBash(command: string, cwd: string, cfg: GuardConfig): string | null;
export function checkReaderPath(tool: 'Read'|'Grep'|'Glob', input: Record<string, unknown>, cwd: string, cfg: GuardConfig): string | null;
export function checkToolCall(input: HookInput, cfg: GuardConfig, ctx?: CheckContext): string | null;
export function parseGuardConfig(text: string): GuardConfig;   // throws on any unknown key or bad value
export async function main(argv: string[]): Promise<number>;   // exit code
```

Rule sets. Each returns the reason for a refusal, or null.
- **Always-on** (every run): this is POC `:29-47` unchanged. It refuses `glab mr merge|accept`, the merge endpoint, the auto-merge forms, a push to a default branch, `--all` and `--mirror`, and a bare push while on a default branch. It adds approve and close (03 FR-10): `glab mr approve`, `merge_requests/<id>/approve` (not `/approvals` or `/unapprove`), `glab mr close`, and `state_event` set to `close` (both the `=` and `:` forms, quoted or not).
- **Agent** (every run): this is POC `:48-50` and `:61-67`. Every `git push` is refused, with "Friday agents never push. Friday pushes your work itself." The rule set also refuses `git -c alias|core.sshCommand|core.hooksPath|credential`, any `glab` ("Friday agents read GitLab with the gitlab_read tool and act with Friday's action tools."), and `curl … gitlab`.
- **History** (`mac-reader` only): this is POC `:54-60`. It refuses amend, `rebase`, `filter-branch`, `filter-repo`, `replace` and `reset --hard`. `bartleby-builder` runs skip it, so the Rebases child (03 FR-6, 05 FR-23) can rebase.
- **Reader** (`mac-reader` only). This is an allowlist. Any Bash command that does not pass is refused:
  1. If the trimmed command equals an entry of `exactCommands`, allow it.
  2. Otherwise run `tokenizeSimple`. It handles single quotes, double quotes and backslash escapes. It refuses `$` and backticks anywhere, a newline, any unquoted `; & | < > ( ) { } * ? [`, and an unquoted leading `~`. So the command is exactly one simple command, with no redirection, substitution, glob or env prefix (`GIT_DIR=/x git log` fails at step 3).
  3. `tokens[0]` must be `git`, and `tokens[1]` must be one of `log`, `show`, `diff`, `blame` or `status`. A global option before the subcommand is refused.
  4. Git-argument rules. Refuse any token equal to, or starting with `<opt>=` for, `--no-index`, `--output`, `--contents`, `--git-dir`, `--work-tree`, `--ext-diff`, `--textconv`, `--ignore-revs-file`. Also refuse `-C`, `-c` and `-O` exactly or as a prefix (`-C50`, `-O/x`). The catalog lists the first eight. `--textconv`, `--ignore-revs-file` and `-O` are added because they make git read a file or run a driver from outside the worktree.
  5. Paths. Check every non-option token, every token after `--`, and every `=value` of an option. If one starts with `/` or `~`, or has a `..` segment, resolve it against `cwd`, take the `realpath` of its longest existing prefix, and require the result to be inside `workDir`. `cwd` must itself resolve inside `workDir`.
- **Reader paths** (`mac-reader`, tools `Read`, `Grep` and `Glob`): the path is `file_path` (Read), or `path` (Grep, Glob), which defaults to `cwd`. For Glob, take also the static prefix of an absolute or `..`-containing `pattern`, which is the part before its first `*?[{`. Its realpath must be inside one of `readRoots`. Realpath means a symlink in the worktree cannot point the agent at `~/.ssh`. This enforces D-27's "nothing else outside the worktree" in Friday's own code, instead of relying on Claude's default handling of reads outside the working folder.

`checkToolCall` sends `Bash` to always-on, then agent, then (for `mac-reader`) history and reader. It sends `Read`, `Grep` and `Glob` to reader paths under `mac-reader`, and lets them through under `bartleby-builder`. Any other tool name returns null. The hook matcher limits which tools reach the guard.

`currentBranch` is POC `branchIn` (`:72-76`), using `spawnSync('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'])`. That is the one synchronous call, and it runs in the hook process, not in the engine.

`main(argv)` takes `argv[0]`, the guard config path. It reads stdin as JSON and loads the config, then calls `checkToolCall`.
- On a refusal, it writes `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":…}}` and returns 0.
- On an allow, it writes nothing and returns 0, so Claude's own permission rules still decide.
- Any error returns 2 with the message on stderr. This covers bad stdin, a missing or invalid config, or an input with no command for `Bash`. Exit 2 blocks the tool call, which is the opposite of the POC's `merge-guard.mjs:85`, where bad input meant allow.

The file ends with `if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));`.

### Exact command lines (`engine/src/permissions/command-lines.ts`)

```typescript
export const SAFE_TOKEN = /^[A-Za-z0-9_./:=@+,-]+$/;
export function expandCommandLines(templates: readonly CommandLineTemplate[], values: Readonly<Record<string, string>>): string[];
```
- Each token is filled with FRI-4's placeholder syntax (`PLACEHOLDER_RE`), in one pass with no re-expansion. A placeholder with no value, or an empty value, throws `CommandLineError`.
- Every expanded token must match `SAFE_TOKEN`. This refuses the `*` and `?` wildcards (03 FR-7) and also spaces, quotes and shell metacharacters. One string is then the agent's command, Claude's `Bash(<line>)` rule and the guard's `exactCommands` entry, and all three match exactly. A failure throws `CommandLineError`, naming the template index, the token and the character.
- The line is `tokens.join(' ')`. The first token must not be `git`, so an exact line cannot get around the reader git rules.

### Profiles (`engine/src/permissions/profiles.ts`)

```typescript
export interface RunPermissionInput {
  profile: ProfileName;
  workDir: string;                         // absolute; worktree (Mac) or per-task clone (Bartleby)
  readRoots: readonly string[];            // absolute; job-folder snapshot, reviewer-skill snapshot
  commandLines: readonly CommandLineTemplate[];   // jobDefinition(key).hosts[host].commandLines
  values: Readonly<Record<string, string>>;
  home: string;                            // the run user's home on its host
  defaultBranch: string;
  ionResyncScript?: string;                // bartleby-builder only; absolute
}
export interface PermissionRules { allow: string[]; deny: string[]; additionalDirectories: string[] }
export const MAC_READER_DENIED_READS: readonly string[];   // the six 03 FR-5 paths, '~/'-relative
export const INTERPRETERS: readonly string[];
export function buildProfileRules(input: RunPermissionInput, exactLines: readonly string[]): PermissionRules;
```

Path rules use Claude's absolute form, `//<path>/**`. Every `workDir`, `readRoots` entry and `ionResyncScript` must be absolute and normalized, and must match `^/[A-Za-z0-9_./@+-]+$`, so no space, quote or glob character can enter a rule. None may be equal to, inside, or a parent of any denied path under `home`. Failures throw `RunSettingsInputError`.

`mac-reader`:
- allow:
  - `Read(//<workDir>/**)` and `Read(//<root>/**)` for each read root. Claude applies `Read` rules to `Grep` and `Glob`.
  - `Bash(git <sub>)` and `Bash(git <sub> *)` for `log`, `show`, `diff`, `blame` and `status`.
  - `Skill`, `Agent` and `mcp__friday`.
  - `Bash(<line>)` for each exact line.
- deny:
  - `Edit`, `Write` and `NotebookEdit`.
  - `Bash(<cmd>)` and `Bash(<cmd> *)` for every `INTERPRETERS` entry (`python`, `python3`, `node`, `npx`, `npm`, `yarn`, `pnpm`, `bun`, `deno`, `ruby`, `perl`, `php`, `sh`, `bash`, `zsh`, `osascript`, `pip`, `pip3`, `uv`, `go`, `make`, `swift`, `java`), and for `curl`, `wget`, `glab`, `gh`, `ssh`, `security`, plus `Bash(git push)` and `Bash(git push *)`.
  - `Read(~/.ssh/**)`, `Read(~/.config/glab-cli/**)`, `Read(~/.claude.json)`, `Read(~/.friday/**)`, `Read(~/Library/Application Support/Friday/**)` and `Read(~/Library/Keychains/**)`.
- `additionalDirectories`: the read roots.
- Exception: an interpreter that is the first token of an exact line (such as `python3` for the Reviews line) is left out of `deny`, because in Claude a deny rule beats every allow rule. The interpreter is still refused for any other command line. It is not in `allow`, so `dontAsk` refuses it. The guard's reader allowlist refuses it too.

`bartleby-builder`:
- allow:
  - `Read`, `Edit` and `Write` of `//<workDir>/**`, plus `Read` of each read root.
  - `Bash(<cmd>)` and `Bash(<cmd> *)` for `yarn`, `npx`, `node`, `go`, `make`, `cd`, `ls` and `cat`.
  - `Bash(git <sub>)` and `Bash(git <sub> *)` for `status`, `diff`, `log`, `show`, `add`, `commit`, `checkout`, `switch`, `rebase`, `merge`, `fetch` and `bundle`.
  - `Bash(<ionResyncScript>)`, when given.
  - The exact lines.
- deny:
  - `Bash(git push)`, `Bash(git push *)`, and the bare and ` *` forms of `curl`, `wget`, `sudo` and `ssh`.
  - `Edit` and `Write` of `//<workDir>/**/.claude/**`, `//<workDir>/.claude/**`, `~/.claude*`, `~/.claude*/**` and `~/.claude.json` (`Edit(~/.claude.json)`, `Write(~/.claude.json)`, named explicitly, 03 FR-6).

### Run settings (`engine/src/permissions/run-settings.ts`)

```typescript
export interface RunFileOptions { nodePath?: string /* default process.execPath */; guardSource?: string /* default compiled guard next to this module */ }
export type RunFileName = 'settings.json' | 'guard-config.json' | 'merge-guard.mjs' | 'merge-guard.sh';
export interface RunFiles { dir: string; files: Readonly<Record<RunFileName, string>>; exactLines: readonly string[] }
export interface WrittenRunSettings { dir: string; settingsPath: string; exactLines: readonly string[] }

export function renderRunFiles(input: RunPermissionInput, dir: string, opts?: RunFileOptions): RunFiles;      // pure, apart from reading the guard source
export async function writeRunSettings(input: RunPermissionInput, dir: string, opts?: RunFileOptions): Promise<WrittenRunSettings>;
export async function validateRunFiles(dir: string, expected: RunFiles): Promise<void>;   // throws RunSettingsInvalidError(problems[])
```

`settings.json` holds exactly these keys:

```json
{
  "permissions": { "defaultMode": "dontAsk", "disableBypassPermissionsMode": "disable", "allow": [], "deny": [], "additionalDirectories": [] },
  "hooks": { "PreToolUse": [ { "matcher": "Bash|Read|Grep|Glob",
    "hooks": [ { "type": "command", "command": "/bin/sh '<dir>/merge-guard.sh'", "timeout": 30 } ] } ] },
  "disableAllHooks": false,
  "enableAllProjectMcpServers": false
}
```

- For `bartleby-builder`, the matcher is `Bash`. `dir` must be absolute and must not contain `'`.
- `merge-guard.sh` is generated with the absolute node path baked in:

```sh
#!/bin/sh
HERE=$(cd "$(dirname "$0")" && pwd) || exit 2
'<nodePath>' "$HERE/merge-guard.mjs" "$HERE/guard-config.json"
[ $? -eq 0 ] && exit 0
echo "Friday's merge guard could not run, so this tool call is blocked." >&2
exit 2
```

Every failure blocks. Claude treats a hook exit code other than 0 and 2 as a non-blocking error, so the wrapper turns every failure into 2 (from POC `merge-guard.sh:15-17`, with no fail-open branch).
- `merge-guard.mjs` is a byte copy of the compiled `dist/src/guard/merge-guard.js`. It is copied per run, so a rebuild during a run cannot change the guard under that run. A missing compiled guard throws `GuardSourceMissingError`.

`writeRunSettings` steps:
1. Create `dir` with mode `0o700`. If `dir` already has entries, throw `RunSettingsInputError`.
2. Write the four files with mode `0o444` (the `.sh` file `0o555`).
3. Read every file back and run `validateRunFiles`.

`validateRunFiles` checks the following, and collects every problem before throwing:
- The JSON parses, the file is under 2 MiB, and it holds exactly the four top-level keys.
- `defaultMode` is `dontAsk`, `permissions.disableBypassPermissionsMode` is `"disable"`, and no allow rule is a bare `Bash`, `Edit`, `Write` or `Read`.
- No allow or deny rule string contains a mode name or `--`. The `allow` and `deny` arrays deep-equal the expected arrays, and so does the guard config.
- Every expanded exact line passes `SAFE_TOKEN`.
- The hook command exists and points into `dir`.
- The sha256 of the guard copy equals the source.
- The `.sh` file's node path is an executable file.

Claude skips a broken settings file without failing the run, which would leave the run with no rules. So a failure here throws, and FRI-10 starts no run.

## Error Handling
- A placeholder value is missing, empty, or has an unsafe character → `CommandLineError`, and no files are written.
- A bad path, a path that overlaps a denied path, `dir` holding `'`, or a non-empty `dir` → `RunSettingsInputError`.
- A file read back differs from what was expected → `RunSettingsInvalidError` with every problem. FRI-10 fails the run (escalation), and no agent starts.
- Inside the hook, any error → exit 2, and the tool call is blocked.
- All classes extend `PermissionConfigError extends Error` (`errors.ts`).

## Unit Test Specifications
`node:test` and `node:assert/strict`, with `tempRoot()` for folders. Any test string that would trip FRI-1's `bypass-permissions` rule is built from fragments.

### Ported POC suite (`merge-guard.test.ts`, from `test/merge-guard.test.mjs:10-100`)
| Case | Expected |
|---|---|
| Merge and auto-merge forms (POC `:11-21` list) | `checkAlwaysOn` refuses each |
| Ordinary commands (POC `:27-34` list) | `checkAlwaysOn` allows each |
| Agent push, force push, `+ref`, glab, curl to gitlab (POC `:40-45`) | `checkAgent` refuses each. A plain `git commit -m` is allowed |
| Missed push forms, and a bare push on master but not on a feature branch (POC `:59-70`) | same as POC |
| Amend, rebase, reset --hard, `-c` overrides (POC `:75-82`) | `checkHistory` or `checkAgent` refuses each. `git -C /w diff --stat` is allowed by `checkHistory` |
| As a hook (POC `:50-56`) | spawned with a config. A merge gives a deny JSON; `ls` under `bartleby-builder` gives empty stdout |
| Wrapper fails closed (POC `:89-100`) | the `.sh` with a node path that does not exist exits 2, even with no `FRIDAY_AGENT` set |

### New guard cases (`merge-guard.test.ts`)
| Case | Input | Expected |
|---|---|---|
| Approve refused | `glab mr approve 5`; `curl -X POST …/merge_requests/5/approve` | refused under both profiles |
| Close refused | `glab mr close 5`; `glab api -X PUT …/merge_requests/5 -f state_event=close` | refused |
| Approvals read allowed | `…/merge_requests/5/approvals` | `checkAlwaysOn` null |
| Builder may rebase | `git rebase origin/main` and `git commit --amend` under `bartleby-builder` | allowed |
| Reader git refusals | `git diff --no-index /x /y`, `git diff --output=/tmp/o`, `git blame --contents /etc/hosts f`, `git -C /x log`, `git --git-dir=/x log`, `git log --work-tree=/x`, `git -c core.pager=x log`, `git diff --ext-diff`, `git blame -C f`, `git diff -O/etc/passwd` | each refused with a reason naming the option |
| Reader path outside | `git log -- ../../other`, `git show /Users/x/f`, `git diff ~/x` | refused |
| Reader shell forms | `git log > /tmp/x`, `git log; curl x`, `git log $(id)`, `` git log `id` ``, `GIT_DIR=/x git log`, `git log \| sh` | refused |
| Reader allowed | `git log --oneline -5`, `git diff origin/master...HEAD -- src/a.ts`, `git show HEAD:src/a.ts`, `git status` | null |
| Reader non-git | `ls`, `python3 x.py` | refused |
| Exact line | the configured line exactly / with ` --extra` appended | null / refused |
| Read paths | Read of `<workDir>/a.ts`, a read root file / `~/.ssh/id_rsa` / a worktree symlink to a file outside | null / refused / refused |
| Glob pattern escape | Glob `pattern: '/Users/*/.ssh/*'` | refused |
| Bad hook input | stdin `not json`; a config with an unknown key | `main` returns 2 |

### Command lines (`permissions-command-lines.test.ts`)
| Case | Expected |
|---|---|
| Fill | `['python3','{{skill_dir}}/scripts/codex_review.py','--repo-path','.','--mr','{{mr_iid}}']` with values → one line, tokens joined by single spaces |
| Missing value | `CommandLineError` naming `mr_iid` |
| Wildcard in value | `mr_iid: '1*'` → `CommandLineError` naming `*` |
| Space or quote in value | `CommandLineError` |
| No re-expansion | value `{{x}}` → refused by `SAFE_TOKEN` (braces) |
| Leading git | `['git','{{a}}']` → `CommandLineError` |

### Profiles and run settings (`permissions-profiles.test.ts`, `run-settings.test.ts`)
| Case | Expected |
|---|---|
| mac-reader refuses writes and secrets | `deny` has `Edit`, `Write`, `Bash(python3 *)`, `Bash(node *)`, `Bash(git push *)`, `Bash(curl *)` and all six denied reads; `allow` has none of them |
| Exact python line | with a `python3` exact line: `Bash(python3 *)` is absent from deny, `Bash(<line>)` is in allow, and `python3 -c x` is still refused by the guard |
| Read roots | `allow` has `Read(//<root>/**)` for each, and `additionalDirectories` equals the roots |
| Root overlaps a secret | root `<home>` or `<home>/.ssh/x` → `RunSettingsInputError` |
| Root with a space | `/a b/c` → `RunSettingsInputError` |
| bartleby-builder runs tests, refuses pushes | `allow` has `Bash(yarn *)`, `Bash(git rebase *)`, `Edit(//<clone>/**)`; `deny` has `Bash(git push *)`, `Bash(curl *)`, `Bash(sudo *)`, `Edit(//<clone>/.claude/**)`, `Edit(~/.claude.json)`, `Write(~/.claude.json)` |
| Written files | `writeRunSettings` writes exactly four files, read-only; `settings.json` keys are exact; `defaultMode` is `dontAsk`; `permissions.disableBypassPermissionsMode` is `"disable"` |
| Hook points into the run folder | the hook command is `/bin/sh '<dir>/merge-guard.sh'`; the matcher is `Bash\|Read\|Grep\|Glob` for the reader and `Bash` for the builder |
| End to end | spawn the written `.sh` with a merge command as hook stdin → deny JSON |
| Tampered file | change a byte of `merge-guard.mjs` after writing, then `validateRunFiles` → `RunSettingsInvalidError` naming the hash |
| Non-empty dir | → `RunSettingsInputError` |
| Nothing written outside `dir` | the temp root holds only `dir` after the write |

### No global guard (`no-global-guard.test.ts`)
Using FRI-1's `listRepoFiles`, the repo has no `hooks.json` and no `.claude-plugin/` folder, and no `.claude/settings*.json` mentions `merge-guard`.

## Notes
- Commit and MR title: `feat(engine): add permission profiles, per-run settings and the merge guard`.
- Build check: from `engine/`, run `npm run check`.
- `--settings` merges its lists with the other setting sources. These rules are only a boundary because FRI-10 also passes `--setting-sources ""` and `--strict-mcp-config` (catalog FRI-10 note, web research section 2). This item only writes the file.
- `-C` in reader git also blocks the copy-detection meaning of `diff -C` and `blame -C`. This is accepted.
- No silent failure is specified. Every refusal carries a reason, and every guard error blocks.

## Cross-plan notes
- FRI-4 (followed): uses `ProfileName`, `HostRunSpec`, `CommandLineTemplate`, `jobDefinition` and `PLACEHOLDER_RE` as written. The `{{name}}` syntax in command lines is the prompt syntax.
- FRI-1 (extended): two allowlist entries for the scan.
- No entries in `cross-plan-notes.md` are addressed to FRI-7.
- Ask FRI-10:
  - Call `writeRunSettings` once per run, into a fresh folder. Suggested location: `appSupportDir()/runs/<run>/settings`. The agent never needs to read it, and 03 FR-5 denies that folder to the agent.
  - Pass `--settings <settingsPath>` and `--permission-mode dontAsk`.
  - Register Friday's MCP server under the name `friday`, so `mcp__friday` matches.
  - Put the job snapshot at a path that matches `^/[A-Za-z0-9_./@+-]+$`, outside the 03 FR-5 paths.
- Ask FRI-9: the same path rule for worktrees. `~/Library/Application Support` has a space and is denied, so it cannot hold them.
- Ask FRI-14: the MCP server key is `friday`.
- Ask FRI-17: use `renderRunFiles` with `nodePath` set to Bartleby's `mike`-owned toolchain node and `home` set to `/home/quickwin`. Copy the four files into the `mike`-owned folder, then run `validateRunFiles` against a read-back.
- Ask FRI-16: provision a `mike`-owned node that `quickwin` can execute, for the hook.
- Ask FRI-20: the skill snapshot path is a read root and the `skill_dir` value. It must pass the path rule.
- Ask FRI-29: the 03 AT-2 probe should also try a `Read` through a symlink in the worktree that points at `~/.ssh`, and expect a refusal.

## Code Comment Guidelines
Avoid comments in code. Details around why code was written or what it does belong in the git commit, not in the source files. Comments which are absolutely vital (security warnings, "do not edit" notes, a `gitleaks:allow` suppression marker on a fixture value) may be included in the source files. So-called 'step comments', i.e. '// initialize connection', '// provide user name', etc. should never be placed in source files. Never reference a spec, plan, or decision-record ID in a code comment, such as '// per AC-3' or '// see D-10'. The ID means nothing to a reader without that document open, and that context belongs in the plan or the git commit, not the source file. This rule applies equally to test names and descriptions (`it('...')`, `describe('...')`). Name the behavior under test, never the criterion or plan ID.

## Revision 2026-12-13

- Review #3 part 1, directive 2: `settings.json`'s `permissions` object gains `"disableBypassPermissionsMode": "disable"` (top-level keys unchanged). `validateRunFiles` requires it, and the "Written files" test asserts it. Deleted the Notes bullet explaining why the key was left out; FRI-1's scan pattern now lets the key through.
- Review #3 part 1, directive 3: `bartleby-builder`'s deny list adds `Edit(~/.claude.json)` and `Write(~/.claude.json)`, and the "bartleby-builder runs tests, refuses pushes" test row checks them.
