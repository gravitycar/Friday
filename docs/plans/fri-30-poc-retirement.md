# Implementation Plan: FRI-30 — POC retirement

## Executive Summary
When Friday v1 has passed its acceptance tests, the old proof of concept (POC) must go. This plan adds one command with a few steps that Mike runs in order. The command first confirms that the acceptance report says "ready". Then it removes the POC's scheduled jobs, its menu bar plugin, its Claude plugin with the merge guard hook, its worktrees and its state folder on the Mac. It removes the POC leftovers on Bartleby. After a separate change deletes `plugins/friday/` from the MAPS repo, it reinstalls the `friday` command so the command no longer points at the POC. A final check proves each removal, and the plan describes the MAPS change exactly.

## Spec Context
01 FR-2 keeps the POC running until v1 passes its acceptance tests. After that, the POC's launchd jobs and SwiftBar plugin are removed, and `plugins/friday/` is removed from the MAPS repo in a separate MAPS change. 01 AC-1 and AT-1 check this by inspection. FRI-30 is the last item. It runs only after FRI-29's report is ready.

Catalog item: FRI-30 — POC retirement
Specification section: 01 FR-2, AC-1, AT-1; 01 DO-NOT-8 (D-26); D-18
Acceptance criteria addressed: 01 AC-1 — POC retired

Constraints observed:
- 01 DO-NOT-8 (catalog): the retirement installs nothing for Mike's sessions. It removes the one global item the POC left, the `friday@mike-maps` plugin with its `PreToolUse` merge guard hook. The check fails if any hook in Mike's Claude settings still names `merge-guard` or `plugins/friday`.
- 01 DO-NOT-6: the POC's `~/.friday/shortcut-token` is deleted and never read, copied or printed. The Keychain check only reads whether a v1 Shortcut token exists. The value is dropped at once and never logged.
- 01 DO-NOT-1 to DO-NOT-5: the command makes no GitLab call and starts no agent.
- 01 DO-NOT-7: this removes the SwiftBar menu bar item and adds no surface.
- 01 Architectural Constraints (no sudo on the Mac): every Mac step runs as Mike, with `launchctl` in `gui/<uid>`. `sudo -n` is used only on Bartleby, where D-15 allows it.

## Dependencies
- Blocked by: FRI-29 (a ready acceptance report).
- Uses:
  - FRI-1: `runCommand`, `runCommandOk`, `appSupportDir`, `ensureDir`, `tempRoot`, `createLogger`.
  - FRI-2: `callEngine`, `EngineUnreachableError`.
  - FRI-5: `KeychainTokenStore`, `TokenMissingError`.
  - FRI-15: `auditPoc`, `installService`, `defaultServiceDeps`, `readInstallRecord`, `ServiceDeps`, `LAUNCHER_MARKER`, `DEFAULT_POC_BIN`, `domain`, `bootout`, and the test helpers `FakeSystem` and `fake-poc`.
  - FRI-16: `POC_LEFTOVERS`, `OWNERSHIP_AUDIT`, `BARTLEBY_LAYOUT`, plus the two additions below.
  - FRI-17: `SSH_OPTS` (`engine/src/bartleby/remote.ts`), and the `bartleby.ssh_host` engine setting through FRI-4's `loadEngineSettings`.
  - FRI-29: `assertEngineIdle` (`engine/scripts/acceptance/preflight.ts`) and the session folder `appSupportDir()/acceptance/<stamp>/`.
- POC facts. Paths are relative to `mike_agentic_programming_system/plugins/friday/` unless they start with `MAPS:`.
  - launchd labels are `com.mike.friday.<process>` (`src/launchd.ts:8`). Each plist sets `FRIDAY_HOME` (`:42`).
  - The state folder is `~/.friday` (`src/paths.ts:17-19`), with `state.db`, `config.json`, `logs/`, `locks/`, `worktrees/`, `work/`, `dry-run/`, `shortcut-token` and `swiftbar/`.
  - Run locks are `locks/<name>.lock` holding a pid (`src/runner.ts:72-94`).
  - `friday setup --swiftbar` links `~/.friday/swiftbar/friday.1m.sh` to `inbox/friday.1m.sh`, then sets SwiftBar's `PluginDirectory` to that folder (`src/cli.ts:272-279`). On 2026-12-13 that folder holds only this link.
  - `friday setup --plugin` adds the marketplace `mike-maps` (the MAPS repo) and installs `friday@mike-maps` at user scope (`src/cli.ts:281-285`). The plugin carries the merge guard hook (`hooks/hooks.json:1-12`). On 2026-12-13 it is installed but disabled (`enabledPlugins`), and `~/.claude/plugins/data/` holds `friday-mike-maps` and `friday-inline`.
  - Worktrees are added to Mike's clones under `~/.friday/worktrees/<project>/<key>` (`src/worktrees.ts:26,31`). The clones are listed in `config.json` `projects[].clone`. On 2026-12-13, `~/metarouter/ion` has four of them.
  - `MAPS:.claude-plugin/marketplace.json` lists only `friday`. `MAPS:package.json` has `build:friday` and `test:friday`. `MAPS:.gitignore:41` ignores `dist/`, so `plugins/friday/dist/` stays on disk after a `git rm`.
  - Bartleby: `setup-quickwin-maps.sh:39` installs `/srv/quickwin/bin/quickwin-claude.sh`. The setup scripts' usage lines run them from `/srv/quickwin/bin/` (`setup-quickwin-repos.sh:4`, `setup-quickwin-maps.sh:4`, `setup-quickwin-tools.sh:3`). `setup-quickwin-tools.sh:17-21` installs a `quickwin`-owned Claude in `~/.local/bin`.

## File Changes

### New Files (Friday repo)
- `engine/scripts/retire-poc/cli.ts`: entry point and command routing.
- `engine/scripts/retire-poc/deps.ts`: `RetireDeps`, `defaultRetireDeps`, `RetireState`, `loadState`, `saveState`.
- `engine/scripts/retire-poc/readiness.ts`: `assertAcceptanceReady`, `NotReadyError`.
- `engine/scripts/retire-poc/inventory.ts`: `PocInventory`, `inventoryPoc`.
- `engine/scripts/retire-poc/retire-mac.ts`: `retireMac`, `RetireRefusedError`.
- `engine/scripts/retire-poc/retire-bartleby.ts`: `retireList`, `retireBartleby`, `bartlebyAudit`.
- `engine/scripts/retire-poc/finish.ts`: `cleanMapsCheckout`, `finishRetirement`.
- `engine/scripts/retire-poc/check.ts`: `RetirementCheck`, `checkRetired`.
- `bartleby/retire-poc-remote.sh`: runs as `mike` on Bartleby and removes the listed paths.
- `docs/runbooks/poc-retirement.md`: the steps, in order, with the expected output of each, and the MAPS change.
- Tests: `engine/test/retire-readiness.test.ts`, `retire-inventory.test.ts`, `retire-mac.test.ts`, `retire-bartleby.test.ts`, `retire-finish.test.ts`, `retire-check.test.ts`.

### Modified Files (Friday repo)
- `engine/package.json`: script `"retire-poc": "npm run build && node dist/scripts/retire-poc/cli.js"`.
- `engine/src/service/poc-audit.ts` (FRI-15, BACKWARD): in the second `pocBin` rule, use the install record's `poc_bin` only when that file exists. Otherwise fall through to rule 3. Without this, a reinstall after the MAPS removal keeps a launcher that forwards to a missing POC.
- `engine/src/bartleby/layout.ts` (FRI-16, BACKWARD, additive): add `POC_BIN_FILES = ['quickwin-claude.sh', 'setup-quickwin-repos.sh', 'setup-quickwin-maps.sh', 'setup-quickwin-tools.sh', 'setup-quickwin-user.sh']` (names under `BARTLEBY_LAYOUT.bin`) and `WORKER_POC_LEFTOVERS = ['/home/quickwin/.local/bin/claude', '/home/quickwin/.local/share/claude']`.
- `engine/src/bartleby/ownership-audit.ts` (FRI-16, additive): check 11 also reports each existing `bin/<POC_BIN_FILES>` and `WORKER_POC_LEFTOVERS` path as a `poc-leftover` warning. It checks the worker paths with `secretFile`-style `sudo -n stat`, as `mike` cannot read `quickwin`'s home.

### MAPS repo change (separate MR, `github.com/gravitycar/mike_agentic_programming_system`)
- `git rm -r plugins/friday`.
- Delete `.claude-plugin/marketplace.json` and the then-empty `.claude-plugin/`. It lists only `friday`.
- `package.json`: remove the `build:friday` and `test:friday` scripts. Dependencies stay, because MAPS's own server uses `better-sqlite3`, so the lockfile does not change.
- `CLAUDE.md`: remove the Friday and Quick Wins status lines (`:19`, `:21`), the two tree lines (`:77`, `:79`) and the `13-friday.md` table row (`:191`). Add one line under status: "Friday moved to its own repo, github.com/gravitycar/Friday, in December 2026." Keep the spec list lines (`:139-140`).
- `docs/specs/13-friday.md`, `14-quick-wins.md`: keep them, because Friday's 01 References cites them. Set `Status: Retired` and add one line naming the Friday repo.
- `.claude/commands/maps.md:168-178` stays as it is. Unattended mode is a MAPS feature that a later Friday job may use.
- Verify: `npm test` passes, and `git grep -n "plugins/friday"` matches only the two retired specs.
- Title: `chore: remove the Friday POC plugin, which now lives in its own repo`.

## Implementation Details

### Deps and state (`deps.ts`)
```typescript
export interface RetireDeps {
  home: string; uid: number;
  run: typeof runCommand;               // every external command; FakeSystem in tests
  call: typeof callEngine;
  tokens: Pick<TokenStore, 'read'>;     // KeychainTokenStore
  service: () => ServiceDeps;           // FRI-15's defaultServiceDeps
  sshHost: () => string;                // loadEngineSettings().bartleby.ssh_host
  now: () => Date;
  out: (line: string) => void;
}
export interface RetireState {
  version: 1; stamp: string;            // UTC YYYYMMDDHHmm of the mac step
  pocHome: string; mapsRoot: string;
  clones: string[];                     // absolute, from the POC config
  steps: Partial<Record<'mac' | 'bartleby' | 'finish', string>>;   // ISO time each step finished
}
export const statePath = () => path.join(appSupportDir(), 'retirement', 'state.json');   // 0o600, atomic write
```
The state file keeps what later steps need after `~/.friday` is gone.

### Readiness gate (`readiness.ts`)
```typescript
export class NotReadyError extends Error {}
export async function assertAcceptanceReady(root = path.join(appSupportDir(), 'acceptance')): Promise<{ stamp: string; report: string }>;
```
- Take the newest session folder by name (`YYYYMMDDHHmm`). With no session folder, throw "No acceptance report. Run npm run acceptance first."
- `report.json` must exist and have `verdict === 'ready'`.
- `report.md` must not contain `Not ready for FRI-30`, and must contain no unticked manual box (`/\[ \]/`).
- Each failure throws `NotReadyError` with the session path and the first reason.

### Inventory (`inventory.ts`), read-only
```typescript
export interface PocInventory {
  pocBin: string | null; mapsRoot: string; pocHome: string | null;
  plists: { label: string; file: string }[];   // ~/Library/LaunchAgents/com.mike.friday.*.plist
  loaded: string[];                            // `launchctl list` labels starting com.mike.friday.
  swiftbar: { dir: string | null; fridayFiles: string[]; otherFiles: string[] };
  plugin: { installed: boolean; marketplaceOnlyFriday: boolean; dataDirs: string[] };
  worktrees: { clone: string; path: string }[];
  liveLocks: { file: string; pid: number }[];
  shortcutTokenFile: boolean;
}
export async function inventoryPoc(d: RetireDeps, state: RetireState | null): Promise<PocInventory>;
```
- `pocBin` comes from FRI-15's `auditPoc(d.service())`. `mapsRoot` is `pocBin`'s fourth parent, else `state.mapsRoot`, else from `DEFAULT_POC_BIN`.
- `pocHome` is the `FRIDAY_HOME` value of the first plist (`plutil -convert json -o -`), else `<home>/.friday`. It is null when the folder does not exist.
- `swiftbar.dir` comes from `defaults read com.ameba.SwiftBar PluginDirectory`. A non-zero exit gives null. A Friday file is one whose real path is under `<mapsRoot>/plugins/friday/` or whose text contains `friday inbox`.
- `plugin.installed` is true when `~/.claude/plugins/installed_plugins.json` has the key `friday@mike-maps`. `marketplaceOnlyFriday` is true when `MAPS:.claude-plugin/marketplace.json` lists only `friday`, or is absent. `dataDirs` lists `~/.claude/plugins/data/friday-mike-maps` and `friday-inline` where they exist.
- `worktrees`: for each `config.json` clone, run `git -C <clone> worktree list --porcelain`. Keep each `worktree` path whose real path is under the real path of `pocHome`.
- `liveLocks`: each `locks/*.lock` whose pid answers `process.kill(pid, 0)`. Plus `pgrep -f plugins/friday/dist/src/cli.js`, where any pid counts.

### Mac step (`retire-mac.ts`)
```typescript
export class RetireRefusedError extends Error {}
export async function retireMac(d: RetireDeps, opts: { yes: boolean; dropShortcutToken: boolean }): Promise<PocInventory>;
```
Checks come first, and each failure throws `RetireRefusedError` before anything changes:
1. `assertAcceptanceReady()`.
2. `readInstallRecord()` is not null, and `engine.status` answers. v1 must be installed and running before the POC goes.
3. `inventory.liveLocks` is empty ("A POC run is in progress; wait for it to end.").
4. `pocHome`, if set, is not `home`, `appSupportDir()` or `/`, and holds `state.db`.
5. When `shortcutTokenFile` is set, `d.tokens.read('shortcut')` must succeed, unless `dropShortcutToken` is set. Otherwise: "Store the Shortcut token in the Keychain with friday token setup shortcut, or pass --drop-shortcut-token."

Without `--yes`, it prints the inventory as a numbered plan and returns. With `--yes`, it saves `RetireState` first, then runs these in order:
1. launchd: run FRI-15's `bootout(d.service(), label)` for every label in `loaded`, or with a plist. Then delete each plist.
2. SwiftBar: delete each file in `fridayFiles`. If `otherFiles` is empty and `dir` equals `<pocHome>/swiftbar`, run `defaults delete com.ameba.SwiftBar PluginDirectory`, then `/usr/bin/pkill -x SwiftBar`. Exit 1 means it was not running. That silent success is kept on purpose:
   - `pkill` uses exit 1 only for "no process matched".
   - The check confirms the end state.
   - The SwiftBar app itself stays installed. Mike removes it with `brew uninstall --cask swiftbar` if he wants.
3. Claude plugin:
   - `claude plugin uninstall friday@mike-maps --scope user`. An "is not installed" message is accepted.
   - When `marketplaceOnlyFriday` is true, `claude plugin marketplace remove mike-maps`.
   - Remove each folder in `dataDirs`.
   - No other Claude setting is edited.
4. Worktrees: for each entry, `git -C <clone> worktree remove --force <path>`. Then `git -C <clone> worktree prune` once for each clone. Mike's other worktrees are never touched.
5. State folder:
   - Make `appSupportDir()/poc-archive/<stamp>/` with mode 0o700.
   - Copy `state.db` (with `-wal` and `-shm` if present), `config.json` and `logs/` into it.
   - Delete `shortcut-token`. Then remove `pocHome` recursively.
6. Mark `steps.mac` and save.

`~/.local/bin/friday` is not changed here. It keeps forwarding POC-only commands until `finish`.

### Bartleby step (`retire-bartleby.ts`, `bartleby/retire-poc-remote.sh`)
```typescript
export type RetireAs = 'root' | 'worker' | 'owner';
export function retireList(): { as: RetireAs; path: string }[];
export async function retireBartleby(d: RetireDeps, opts: { yes: boolean }): Promise<void>;
export async function bartlebyAudit(d: RetireDeps): Promise<{ code: number; findings: Finding[] }>;
```
- `retireList()` gives:
  - `root` for `/srv/quickwin/mirrors` and `/srv/quickwin/maps`, from `POC_LEFTOVERS`.
  - `worker` for `/srv/quickwin/work/ion`, `/srv/quickwin/work/roost` and `WORKER_POC_LEFTOVERS`.
  - `owner` for each `BARTLEBY_LAYOUT.bin/<POC_BIN_FILES>`.
- `retireBartleby` first runs FRI-29's `assertEngineIdle(call)`, because `quickwin` must be idle. Without `--yes`, it prints the list. With `--yes`:
  1. Write the list as `<as> <path>` lines to a temp file.
  2. `ssh <SSH_OPTS> <host> mkdir -p -m 700 .friday-retire`.
  3. `scp -q -o BatchMode=yes <script> <list> <host>:.friday-retire/`.
  4. `ssh <SSH_OPTS> <host> bash .friday-retire/retire-poc-remote.sh .friday-retire/retire-list.txt`, then `rm -rf .friday-retire`.
  5. Run `bartlebyAudit`.
  6. Set `steps.bartleby`.
- The script carries no path literals. The list comes from `layout.ts`, so FRI-16's literal and "no POC patterns" tests still hold.
- `bartlebyAudit` runs `ssh <SSH_OPTS> <host> bash <OWNERSHIP_AUDIT> --expect-idle --json`. It parses the JSON findings. It passes on exit 0 with no `poc-leftover` finding, as FRI-16's ask requires.

`retire-poc-remote.sh` (`set -euo pipefail`, run with stdin from `/dev/null` through `ssh -n`):
1. Refuse unless `id -un` is `mike` and `pgrep -u quickwin` finds nothing. The refusal reads "quickwin has running processes; pause Friday first".
2. For each line, validate before acting:
   - The path matches `^/(srv/quickwin|home/quickwin)/[A-Za-z0-9._/-]+$` and contains no `..`.
   - `root` takes only `/srv/quickwin/<one name>`.
   - `worker` takes only paths under `/srv/quickwin/work/` or `/home/quickwin/`.
   - `owner` takes only `/srv/quickwin/bin/<one name>`.
   Any bad line exits 2 before anything is removed.
3. Remove each existing path with `rm -rf --one-file-system --`, run as `sudo -n` (root), `sudo -n -u quickwin` (worker) or directly (owner). `rm` never follows a planted symlink. Print `removed <path>` or `absent <path>`.

### Finish step (`finish.ts`), after the MAPS MR is merged
```typescript
export async function cleanMapsCheckout(d: RetireDeps, mapsRoot: string, opts: { yes: boolean }): Promise<string[]>;
export async function finishRetirement(d: RetireDeps, opts: { yes: boolean }): Promise<RetirementCheck[]>;
```
1. Require `steps.mac`.
2. `git -C <mapsRoot> fetch origin`. Then `git ls-tree -d origin/main -- plugins/friday` must be empty. Otherwise refuse: "The MAPS change is not merged yet."
3. `cleanMapsCheckout`:
   - `git ls-files -- plugins/friday` must be empty. Otherwise refuse: "Check out and pull main in <mapsRoot>."
   - List `git status --porcelain --ignored -- plugins/friday`. Each entry must be `!!` (ignored, such as `dist/`) or `??`.
   - Print the entries, then remove `<mapsRoot>/plugins/friday`. Without `--yes`, it only prints.
4. `installService(d.service())`. This is FRI-15's install run again. With the POC bin gone and the `poc-audit.ts` change, the launcher is written without its POC block, and the record's `poc_bin` is null.
5. Set `steps.finish`, then run `checkRetired`.

### Retirement check (`check.ts`)
```typescript
export interface RetirementCheck { id: string; pass: boolean; why: string }
export async function checkRetired(d: RetireDeps, opts: { bartleby: boolean }): Promise<RetirementCheck[]>;
```
The results are written to `appSupportDir()/retirement/check-<UTC stamp>.json`. The CLI exits 0 only when every check passes.

| Id | Passes when |
|---|---|
| `launchd-plists` | no `~/Library/LaunchAgents/com.mike.friday.*.plist` (01 AT-1) |
| `launchd-loaded` | `launchctl list` shows no label starting `com.mike.friday.` (01 AT-1) |
| `swiftbar` | SwiftBar's `PluginDirectory` is unset, or that folder has no Friday file by the inventory rule (01 AT-1) |
| `claude-plugin` | `installed_plugins.json` has no `friday@mike-maps`; `settings.json` has no `friday@mike-maps` in `enabledPlugins` and no `mike-maps` marketplace; no data folder from the inventory list remains |
| `no-global-guard` | no hook command in `~/.claude/settings.json` or `settings.local.json` contains `merge-guard` or `plugins/friday` (01 DO-NOT-8) |
| `command` | `~/.local/bin/friday` holds `LAUNCHER_MARKER`, no `POC=` line and no `plugins/friday`; `readInstallRecord().poc_bin` is null (FRI-15 ask) |
| `poc-audit` | `auditPoc` gives `pocBin` null and no entries |
| `poc-home` | `state.pocHome` does not exist; the archive holds `state.db` and no `shortcut-token` |
| `poc-worktrees` | no clone in `state.clones` lists a worktree under `state.pocHome` |
| `maps-tree` | `origin/main` and the working tree have no `plugins/friday`; `package.json` has no `build:friday` or `test:friday`; no marketplace file lists `friday` (01 AT-1) |
| `bartleby` | `bartlebyAudit` passes (skipped with `--no-bartleby`, recorded as a fail with "not checked") |
| `engine` | `engine.status` answers, so v1 still runs |

### CLI (`cli.ts`)
`npm run retire-poc -- <command> [--yes]`. Exit 0 means done and passing. Exit 1 means refused, failed, or a check failed. Exit 2 means a usage error.

| Command | Does |
|---|---|
| `plan` | readiness gate and inventory, printed; changes nothing |
| `mac [--yes] [--drop-shortcut-token]` | `retireMac` |
| `bartleby [--yes]` | `retireBartleby` |
| `finish [--yes]` | `finishRetirement` |
| `check [--no-bartleby]` | `checkRetired` |

### Runbook (`docs/runbooks/poc-retirement.md`)
1. `npm run retire-poc -- plan`. Confirm the acceptance session it names.
2. `friday pause`, then wait until `friday status` shows no running agent.
3. `retire-poc -- mac`, read the plan, then run `mac --yes`.
4. `retire-poc -- bartleby --yes`. Expect `removed` lines and an audit with no warnings.
5. `friday resume`.
6. The MAPS change (section above): branch, commit, open the PR, merge it, then pull `main` in the MAPS checkout.
7. `retire-poc -- finish --yes`. Expect the install output with no POC audit entries, then every check passing.
8. Optional: `brew uninstall --cask swiftbar`. Remove any `needs-mike` or `bot-gave-up` labels the POC left on open MRs by hand, because v1 has no label action.

## Error Handling
- The report is not ready, v1 is not installed or not running, a POC run is live, the POC home looks wrong, or the Shortcut token is not yet in the Keychain → `RetireRefusedError` or `NotReadyError` before any change, naming the fix.
- A `launchctl`, `claude`, `git`, `ssh` or `scp` failure → it throws with the command, the exit code and stderr. Steps already done stay done. Each step is safe to run again, because it acts only on what the inventory still finds.
- The remote script finds a bad list line or a busy `quickwin` → exit 2 and nothing removed. The Mac command reports it.
- `finish` before the MAPS merge, or with tracked POC files in the checkout → refused.
- Silent defaults, each justified above: SwiftBar `pkill` exit 1, and "plugin is not installed" on uninstall. The check confirms the end state in both cases.

## Unit Test Specifications
The tests use `node:test` under `tempRoot()`, with FRI-15's `FakeSystem` (an unscripted command fails the test) and the `fake-poc` home, extended with plists, `config.json`, `locks/`, `swiftbar/` and a Claude folder.

| Case | Expected |
|---|---|
| No acceptance session | `NotReadyError` "No acceptance report" |
| Newest report says "Not ready for FRI-30" (older one ready) | `NotReadyError` naming the newest session |
| Unticked manual box | `NotReadyError` |
| Ready report | resolves with the stamp |
| Inventory | finds 2 plists, the loaded label, the SwiftBar link, the installed plugin, 2 POC worktrees (and not Mike's third worktree), `FRIDAY_HOME` from the plist |
| `mac` without `--yes` | prints the plan; FakeSystem records no writing command; no file changes |
| `mac --yes` order | bootout comes before the plist delete; plugin uninstall comes before marketplace remove; worktree remove comes before the home removal |
| Live lock | lock with the test's own pid → refused, nothing changed |
| Stale lock | pid not alive → not a refusal |
| Engine down | `call` unreachable → refused |
| POC home is `home` | refused |
| Shortcut token not in Keychain | refused; with `--drop-shortcut-token` it continues |
| Archive | holds `state.db`, `config.json`, `logs/`; no `shortcut-token`; mode 0o700; `pocHome` gone |
| SwiftBar folder with another plugin | only the Friday link removed; no `defaults delete`, no `pkill` |
| Marketplace with a second plugin | `marketplace remove` not called |
| `retireList` | every path passes the script's own validation; forms match their `as` |
| Remote script (bash with stub `sudo`, `rm`, `pgrep`, `id` on PATH) | rejects `/etc/passwd`, `..`, `worker /srv/quickwin/bin/x`; refuses when `pgrep` finds a process; for valid lines calls `rm -rf --one-file-system --` under the right user; `bash -n` passes |
| Remote words | every `ssh` call has `-n` and words matching FRI-17's remote word pattern |
| Audit parse | a `poc-leftover` finding → fail; exit 0 with none → pass |
| `finish` before merge | `ls-tree` non-empty → refused |
| Checkout with tracked POC files | refused |
| Checkout with only ignored `dist/` | lists and removes it; then `installService` runs |
| FRI-15 change | record `poc_bin` path missing → `auditPoc` gives `pocBin` null |
| Check, all clean | every check passes; JSON written |
| Check, each failure | a launcher with `POC=`, a `com.mike.friday.x.plist`, a `merge-guard` hook in `settings.json`, a `plugins/friday` folder: each fails its own check id only |

### Key scenario: full retirement on a fake home
Setup: a fake POC home, a fake MAPS repo (a bare `origin` plus a checkout with `plugins/friday` tracked and `dist/` ignored), an installed FRI-15 launcher with a POC block, and a ready acceptance report.
Action: run `mac --yes`. Then commit a removal of `plugins/friday` on the fake origin `main`, pull, and run `finish --yes` with Bartleby skipped.
Expected: every check except `bartleby` passes, the launcher has no `POC=` line, and the POC stub is no longer reachable through `friday act`, which reaches v1 and exits 2 for an unknown command.

## Notes
- Commit and MR title (Friday repo): `chore(retire): add the POC retirement commands and runbook`. The change is one-time tooling.
- Build check: `npm --prefix engine run check`. The live steps need Mike, the installed engine, Bartleby and the MAPS PR.
- The Mac step runs before the MAPS change on purpose. If the code went first, the POC's launchd jobs would fail every interval until removed.
- The `~/.claude.json` project entries for old `~/.friday/work/*` folders are Claude's own history. They are left alone.

## Cross-plan notes
- From FRI-15 (honored): `finish` runs `installService` again, and `check` confirms that `~/.local/bin/friday` names no POC path and that no `com.mike.friday.*` plist remains.
- From FRI-16 (honored): removes `POC_LEFTOVERS`, the POC files in `/srv/quickwin/bin` and `quickwin`'s `~/.local/bin/claude` (plus `~/.local/share/claude`, where that installer keeps versions), then reruns the audit and expects no warnings.
- From FRI-29 (honored): the gate refuses unless the newest report is ready.
- BACKWARD to FRI-15: `auditPoc` uses the record's `poc_bin` only when the file exists.
- BACKWARD to FRI-16 (additive): `POC_BIN_FILES` and `WORKER_POC_LEFTOVERS` in `layout.ts`, and the audit reports them as `poc-leftover`. Before FRI-30 they are warnings only, so FRI-29's `clean` audit still passes.
- FRI-29 (applied there by Review #3 part 3 directive 1): `report.json` carries `verdict: 'ready' | 'not-ready'` and `missing`, `verdict` is `ready` only when every required check passed, and `report.md` renders each manual item as `- [ ]`, for Mike to tick as `[x]`. FRI-30 changes no FRI-29 file.
- No later item exists, so this plan places no request on one.

## Code Comment Guidelines
Avoid comments in code. Details around why code was written or what it does belong in the git commit, not in the source files. Comments which are absolutely vital (security warnings, "do not edit" notes, a `gitleaks:allow` suppression marker on a fixture value) may be included in the source files. So-called 'step comments', i.e. '// initialize connection', '// provide user name', etc. should never be placed in source files. Never reference a spec, plan, or decision-record ID in a code comment, such as '// per AC-3' or '// see D-10'. The ID means nothing to a reader without that document open, and that context belongs in the plan or the git commit, not the source file. This rule applies equally to test names and descriptions (`it('...')`, `describe('...')`). Name the behavior under test, never the criterion or plan ID.

## Revision 2026-12-13
- Directive 1 (Review #3 part 3): the backward ask to FRI-29 is now applied in FRI-29's own plan, where "ready" also requires full coverage of the required checks. The cross-plan note says so. No change to FRI-30's code; `assertAcceptanceReady` already reads `verdict` and refuses unticked boxes.
