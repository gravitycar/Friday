# Implementation Plan: FRI-16 — Bartleby provisioning and ownership audit

## Executive Summary
Bartleby is the Ubuntu machine where Friday's build agents run as the restricted user `quickwin`. This plan rewrites the scripts that set that machine up, so that Mike's user owns every program, tool and setting that matters, and `quickwin` owns only its home and its own work folders. It also adds an audit script that checks, file by file, that `quickwin` cannot change anything Mike's user later runs or reads as git settings. The audit is the proof for the safety rule "quickwin cannot reach mike".

## Spec Context
03 FR-18 and D-13 say `mike` owns every Bartleby file `mike` runs, and `quickwin` cannot write any of it. 03 FR-3 and D-16 give `quickwin` a read-only GitLab token used only through a credential helper. D-15 keeps `mike`'s passwordless sudo, so the ownership split is the only barrier. D-29 removes the Bartleby mirrors, D-33 makes every task use a fresh clone (FRI-17 makes it), and D-34 drops `glab` from Bartleby. FRI-17 runs agents on what this item provisions. FRI-29 runs the audit for 03 AT-8.

Catalog item: FRI-16 — Bartleby provisioning and ownership audit
Specification section: 03 FR-3, FR-6 (Ion resync script), FR-15 (script files, no stdin), FR-18; D-13, D-15, D-16, D-29, D-33, D-34
Acceptance criteria addressed: 03 AC-8 — quickwin cannot reach mike (the audit script and the provisioning it checks; the live run is FRI-29's).

Constraints observed:
- 01 DO-NOT-5: `quickwin` gets only the legacy read token. The token install step refuses a token whose scopes are not exactly `read_api` and `read_repository`. No GitLab write credential exists on Bartleby (D-29).
- 01 DO-NOT-6: no token is in the repo. Tokens are typed into a hidden terminal prompt and passed only on stdin. Test fixtures carry `gitleaks:allow`.
- 03 FR-15 (applied to provisioning too): every remote step is a script file run with stdin from `/dev/null`. The one exception is the interactive token step, which reads the terminal.

## Dependencies
- Blocked by: FRI-7. It needs a `mike`-owned node that `quickwin` can run, for the merge guard hook (cross-plan note from FRI-7). This plan provides `BARTLEBY_NODE`.
- Uses: FRI-1 (`engine/` layout, `node:test`, `tempRoot()`, the repo scan, `npm run build`). POC scripts in `plugins/friday/bartleby/`.
- Blocks: FRI-17 (runner and adapter use the layout constants and the installed files).
- POC reused:
  - `setup-quickwin-user.sh:16-29` (create the user, drop its groups, `mike ALL=(quickwin) NOPASSWD: ALL` sudoers with `visudo -cf`) and `:38-41` (hasura).
  - `setup-quickwin-tools.sh:13-26` (toolchain paths `node-22.23.4` and `go-1.26.10` copied from Mike's asdf installs).
  - `setup-quickwin-repos.sh:36-41` (Ion `.env` files).
  - `quickwin-resync-ion.sh:9-37` (the resync steps).
- POC changed (each one breaks 03 FR-18):
  - `setup-quickwin-user.sh:33`: `/srv/quickwin` was `quickwin`-owned with mode `2770`.
  - `setup-quickwin-tools.sh:10` and `setup-quickwin-repos.sh:7`: `umask 002`.
  - `setup-quickwin-repos.sh:14-15,28`: `safe.directory` and `chmod -R g+rwX` on the mirrors.
  - `setup-quickwin-tools.sh:18-21`: a `quickwin`-owned Claude in `~/.local/bin`.
  - `quickwin-resync-ion.sh:8`: a fixed shared clone path.
- POC dropped: `setup-quickwin-maps.sh`, `quickwin-claude.sh`, the mirror and shared-clone parts of `setup-quickwin-repos.sh:17-34`, and the `NPM_READ_TOKEN` placeholder (`setup-quickwin-tools.sh:37`). Ion's `.yarnrc.yml` already defaults that variable.

## Bartleby Layout (what provisioning makes true)

| Path | Owner:group | Mode | Contents |
|---|---|---|---|
| `/srv/quickwin` | root:root | 0755, no setgid | — |
| `/srv/quickwin/bin` | mike:mike | 0755, files 0755 | resync script, credential helper, profile helper, audit, FRI-17's runner |
| `/srv/quickwin/toolchains` | mike:mike | 0755 | `node-22.23.4`, `go-1.26.10`, `claude/bin/claude` |
| `/srv/quickwin/etc` | mike:mike | 0755, file 0644 | `gitconfig` (identity, credential helper) |
| `/srv/quickwin/env` | mike:quickwin | 0750, files 0640 | `ion/.env`, `ion/packages/app/.env` |
| `/srv/quickwin/runs` | mike:quickwin | 0750 | FRI-17's per-run job copies, settings and hook files |
| `/srv/quickwin/work` | quickwin:quickwin | 2770 | `quickwin`'s per-task clones (FRI-17) |
| `/home/quickwin` | quickwin:quickwin | 0750 | `.gitlab-read-token` and `.claude-oauth-token`, both 0600 |

Accounts:
- `quickwin` is in no group but its own. It is removed from `sudo`, `admin`, `wheel`, `adm`, `docker`, `lxd`, `libvirt`, `disk`, `shadow` and `mike`.
- `mike` stays in group `quickwin`. That gives read access only, and FRI-18 uses it.
- `quickwin` has no sudo rights.
- `quickwin` is listed in `/etc/cron.deny` (and `/etc/at.deny` when `at` is installed).
- `quickwin` has systemd linger off. With no cron and no linger, nothing can restart a process after FRI-17 ends it (D-33).

POC side by side (01 FR-2): `/srv/quickwin/mirrors`, `/srv/quickwin/maps` and the POC clones `work/ion` and `work/roost` are left untouched, so the POC keeps working until FRI-30. Changing the owner of `/srv/quickwin` and `bin` does not break the POC, because `quickwin` only reads and runs files there.

## File Changes

### New Files
- `bartleby/provision.sh`: runs on the Mac. It builds the engine, stages files to Bartleby, and runs the remote steps.
- `bartleby/provision-remote.sh`: runs as `mike` on Bartleby and calls the steps in order.
- `bartleby/setup-quickwin-user.sh`: root step. It creates the user, groups, sudoers rule, folders, cron and linger settings, `acl`, and hasura.
- `bartleby/setup-quickwin-tools.sh`: `mike` step. It installs the toolchains, corepack, the `mike`-owned Claude, `etc/gitconfig`, and `quickwin`'s profile block.
- `bartleby/setup-quickwin-repos.sh`: `mike` step. It stages the Ion `.env` files only.
- `bartleby/install-quickwin-secrets.sh`: interactive. It installs the Claude login token or the GitLab read token for `quickwin`, then checks it.
- `bartleby/bin/quickwin-resync-ion.sh`: rewritten from the POC.
- `bartleby/bin/git-credential-gitlab-read`: the credential helper.
- `bartleby/bin/quickwin-profile.sh`: run as `quickwin`. It writes the v1 `~/.profile` block.
- `bartleby/bin/check-read-token.sh`, `bartleby/bin/check-claude-login.sh`: run as `quickwin` by the secrets step.
- `bartleby/bin/ownership-audit.sh`: the audit wrapper (`mike`-owned node).
- `engine/src/bartleby/layout.ts`: the layout constants. No imports.
- `engine/src/bartleby/ownership-audit.ts`: the audit. It imports only `node:` built-ins and `./layout.js`.
- Tests: `engine/test/bartleby-layout.test.ts`, `engine/test/ownership-audit.test.ts`, `engine/test/bartleby-scripts.test.ts`.

### Modified Files
- None. The POC's `plugins/friday/bartleby/` stays as it is until FRI-30.

## Implementation Details

### Layout constants (`engine/src/bartleby/layout.ts`)

```typescript
export const BARTLEBY_USERS = { owner: 'mike', worker: 'quickwin' } as const;
export const BARTLEBY_LAYOUT = {
  root: '/srv/quickwin', bin: '/srv/quickwin/bin', toolchains: '/srv/quickwin/toolchains',
  etc: '/srv/quickwin/etc', env: '/srv/quickwin/env', runs: '/srv/quickwin/runs',
  work: '/srv/quickwin/work', ownerHome: '/home/mike', workerHome: '/home/quickwin',
} as const;
export const OWNED_TREES = ['bin', 'toolchains', 'etc', 'env', 'runs'] as const;   // keys of BARTLEBY_LAYOUT
export const POC_LEFTOVERS = ['/srv/quickwin/mirrors', '/srv/quickwin/maps', '/srv/quickwin/work/ion', '/srv/quickwin/work/roost'] as const;
export const BARTLEBY_NODE = '/srv/quickwin/toolchains/node-22.23.4/bin/node';
export const BARTLEBY_CLAUDE = '/srv/quickwin/toolchains/claude/bin/claude';
export const BARTLEBY_GIT_CONFIG = '/srv/quickwin/etc/gitconfig';
export const ION_RESYNC_SCRIPT = '/srv/quickwin/bin/quickwin-resync-ion.sh';
export const GIT_CREDENTIAL_HELPER = '/srv/quickwin/bin/git-credential-gitlab-read';
export const OWNERSHIP_AUDIT = '/srv/quickwin/bin/ownership-audit.sh';
export const ION_ENV_DIR = '/srv/quickwin/env/ion';
export const ION_ENV_FILES = ['.env', 'packages/app/.env'] as const;
export const WORKER_READ_TOKEN_FILE = '/home/quickwin/.gitlab-read-token';
export const WORKER_CLAUDE_TOKEN_FILE = '/home/quickwin/.claude-oauth-token';
export const BARTLEBY_AGENT_PATH = [
  '/srv/quickwin/bin', '/srv/quickwin/toolchains/claude/bin', '/srv/quickwin/toolchains/node-22.23.4/bin',
  '/srv/quickwin/toolchains/go-1.26.10/bin', '/usr/local/bin', '/usr/bin', '/bin',
].join(':');
```

`BARTLEBY_AGENT_PATH` holds only root-owned or `mike`-owned folders. It leaves out `~/.local/bin`, which `quickwin` can write. The shell scripts repeat these paths as literals. A test (below) checks that each literal in a script appears in `layout.ts`, so the two cannot drift.

### Mac-side driver (`bartleby/provision.sh`)
Usage: `bartleby/provision.sh [--host bartleby.local]`. It runs under `set -euo pipefail` and does the following, in order:
1. Runs `npm --prefix engine run build`.
2. Builds a local stage folder (`mktemp -d`) holding:
   - `bartleby/*.sh` and `bartleby/bin/*`.
   - `audit/ownership-audit.js` and `audit/layout.js`, copied from `engine/dist/src/bartleby/`.
   - `audit/package.json`, with `{"type":"module"}`.
3. Runs `rsync -a --delete --chmod=Du=rwx,Dgo=,Fu=rwx,Fgo= <stage>/ <host>:.friday-provision/`. The stage lands in `mike`'s home with mode 0700, so `quickwin` cannot touch it.
4. Runs `ssh -n <host> bash .friday-provision/provision-remote.sh --git-name <n> --git-email <e>`. The name and email come from `git config user.name` and `git config user.email` on the Mac. Neither is a secret.
5. Prints the audit report, and exits with the remote exit code.

### Remote steps (`bartleby/provision-remote.sh`, as `mike`)
`set -euo pipefail; umask 022`. The steps run in this order, and each runs as a file:
1. `sudo -n bash ~/.friday-provision/setup-quickwin-user.sh < /dev/null`.
2. Install bin. For each file in `~/.friday-provision/bin/`, run `install -m 0755 <f> /srv/quickwin/bin/`. Then copy `audit/` to `/srv/quickwin/bin/audit/` with mode 0755 for folders and 0644 for files. Unrelated POC files already in `bin` stay.
3. `bash ~/.friday-provision/setup-quickwin-tools.sh --git-name … --git-email … < /dev/null`.
4. `bash ~/.friday-provision/setup-quickwin-repos.sh < /dev/null`.
5. `bash /srv/quickwin/bin/ownership-audit.sh < /dev/null`, and exit with its code.

### Root step (`bartleby/setup-quickwin-user.sh`)
Refuse to run unless `id -u` is 0. All of these steps are safe to rerun:
- Install `acl` if `getfacl` is missing (`apt-get install -y acl`).
- Create `quickwin` if it is missing (POC `:16-18`), with shell `/bin/bash`.
- Remove `quickwin` from each privileged group listed above, and from `mike`'s primary group (`gpasswd -d … || true`). Run `usermod -aG quickwin mike`.
- Write the sudoers file `/etc/sudoers.d/friday-quickwin` with `mike ALL=(quickwin) NOPASSWD: ALL`, mode 0440, checked with `visudo -cf` (POC `:26-29`). Never write a rule for `quickwin`.
- Folders:
  - `install -d` with the owners and modes in the layout table.
  - Then `chown -R mike:mike` and `chmod -R go-w` on `bin`, `toolchains` and `etc`.
  - `chown -R mike:quickwin` and `chmod -R go-w,o-rwx` on `env` and `runs`.
  - `chmod g-s` on `/srv/quickwin` and on the `mike`-owned trees. The POC made `/srv/quickwin` setgid, and a plain octal `chmod` keeps setgid on a folder.
  - `chown root:root /srv/quickwin` and `chmod 0755 /srv/quickwin`.
  - `chmod 0750 /home/quickwin`.
- Add a `quickwin` line to `/etc/cron.deny` if it is missing. Do the same for `/etc/at.deny` when `/usr/bin/at` exists. Run `loginctl disable-linger quickwin || true`.
- Install hasura (POC `:39-41`) as root:root 0755 in `/usr/local/bin`.
- Never `chown` or `chmod` through a path inside `/home/quickwin` or `/srv/quickwin/work`. Root following a symlink that `quickwin` planted would hand `quickwin` a system file.

### Tools step (`bartleby/setup-quickwin-tools.sh`, as `mike`)
`umask 022`. It takes `--git-name` and `--git-email`, and each must match `^[^\n"\\]+$`.
- Toolchains: if `node-22.23.4` or `go-1.26.10` is missing, run `cp -a` from `~/.asdf/installs/nodejs/22.23.4` or `~/.asdf/installs/golang/1.26.10/go`. Then `chmod -R go-w`, and check that each binary runs (`--version`, `go version`).
- Corepack: `<node>/bin/corepack enable --install-directory <node>/bin`, run as `mike`, so the `yarn` shim is `mike`-owned.
- Claude:
  - Take `src=$(readlink -f "$(command -v claude)")` from `mike`'s own install.
  - Run `install -D -m 0755 "$src" /srv/quickwin/toolchains/claude/bin/claude.new`, then `mv -f` it over `claude`.
  - Check that `claude --version` matches `mike`'s.
  - The binary is `mike`-owned, so a run cannot replace it, and the auto-updater cannot write it either (FRI-10 also sets `DISABLE_AUTOUPDATER=1`).
  - To upgrade Claude on Bartleby, rerun this step.
- Write `/srv/quickwin/etc/gitconfig` (0644, through a temporary file and `mv`):

```ini
[user]
	name = <git-name>
	email = <git-email>
[core]
	editor = true
[credential]
	helper =
[credential "https://gitlab.com"]
	helper = /srv/quickwin/bin/git-credential-gitlab-read /home/quickwin/.gitlab-read-token
```

- `editor = true` makes a `git rebase --continue` or `git merge` that would open an editor, during a run with no terminal, keep the default message instead of hanging or failing (FRI-22's ask).
- Profile: run `sudo -n -u quickwin -H /srv/quickwin/bin/quickwin-profile.sh < /dev/null`. It runs as `quickwin`, so `mike` writes nothing in `quickwin`'s home.

### Repos step (`bartleby/setup-quickwin-repos.sh`, as `mike`)
For each file in `ION_ENV_FILES`, run `install -D -m 0640 -g quickwin ~/metarouter/ion/<f> /srv/quickwin/env/ion/<f>`. A missing source fails with its path. There are no clones, mirrors, `safe.directory` entries or git commands. FRI-17's runner copies these files into each fresh clone.

### Credential helper (`bartleby/bin/git-credential-gitlab-read`)

```sh
#!/bin/sh
set -u
[ "${2:-}" = get ] || exit 0
proto= host=
while IFS='=' read -r k v; do
  [ -z "$k" ] && break
  case $k in protocol) proto=$v ;; host) host=$v ;; esac
done
[ "$proto" = https ] && [ "$host" = gitlab.com ] || exit 0
[ -r "$1" ] || { echo "GitLab read token missing: $1" >&2; exit 1; }
IFS= read -r tok < "$1" || [ -n "${tok:-}" ]
printf 'username=quickwin\npassword=%s\n' "$tok"
```

- `$1` is the token path, from `gitconfig`. Git appends the operation as `$2`.
- `printf` is a shell built-in, so the token never appears in a process argument list.
- The helper answers only for `https://gitlab.com`, and `store` and `erase` do nothing.

### Profile helper (`bartleby/bin/quickwin-profile.sh`, as `quickwin`)
- Remove the POC block, from `# --- friday quickwin ---` to its `NPM_READ_TOKEN` line. Replace it with one block between `# --- friday v1 ---` and `# --- end friday v1 ---`. The block exports `PATH="<BARTLEBY_AGENT_PATH>"`, plus `CLAUDE_CODE_OAUTH_TOKEN` read from the token file when that file exists.
- Write to a temporary file in `$HOME`, then `mv`.
- This block serves FRI-13's Resume (`bash -lc`) only. Runs do not read it (see the ask to FRI-17).
- The POC's worker calls `claude` from PATH, so it now finds the `mike`-owned binary. That binary is the same version, so this is harmless.

### Secrets step (`bartleby/install-quickwin-secrets.sh claude|gitlab-read`)
Run with `ssh -t <host> bash .friday-provision/install-quickwin-secrets.sh <kind>`. It is the one interactive step.
1. `read -rs -p "<prompt>" tok < /dev/tty`. An empty value fails.
2. For `gitlab-read`, refuse unless the value starts with `glpat-`. For `claude`, refuse unless it starts with `sk-ant-oat`.
3. `printf '%s\n' "$tok" | sudo -n -u quickwin -H sh -c 'umask 077; cat > "$1.new" && mv -f "$1.new" "$1"' sh <file>`. The file is `WORKER_READ_TOKEN_FILE` or `WORKER_CLAUDE_TOKEN_FILE`, and the token travels on stdin only.
4. Check the token as `quickwin`:
   - `gitlab-read` runs `check-read-token.sh`. It reads the file, then pipes `PRIVATE-TOKEN: <tok>` into `curl -fsS -H @- https://gitlab.com/api/v4/personal_access_tokens/self`. The JSON goes to `node -e`, which requires `active: true` and sorted `scopes` equal to `["read_api","read_repository"]`. Then `git -c include.path=/srv/quickwin/etc/gitconfig ls-remote https://gitlab.com/metarouter/ion.git HEAD` must succeed.
   - `claude` runs `check-claude-login.sh`. It exports the token from the file, then runs `claude -p 'Reply with OK.' --model haiku --setting-sources "" --strict-mcp-config --output-format json --max-budget-usd 0.05 < /dev/null`, which must give `is_error: false`.
5. On a failed check, delete the file and exit 1 with the reason, such as "token has scope api; Bartleby takes only read_api and read_repository".

### Ion resync (`bartleby/bin/quickwin-resync-ion.sh`)
`set -euo pipefail; umask 077`. Guards, each with exit 2 and a message:
- `id -un` must be `quickwin`.
- `top=$(git rev-parse --show-toplevel)`, and `realpath "$top"` must start with `/srv/quickwin/work/`.
- `$top/packages/hasura/Makefile` must exist.

Then `cd "$top"` and run the POC steps `:11-37` unchanged: yarn install, the `.yarn/cache` checkout, cypress verify, hasura migrate and reload with `make setup`, restarting the dev server, and the readiness poll. The POC's optional Cypress spec arguments (`:39-42`) are dropped. FRI-7 allows the script only as an exact line with no arguments. The agent can run `npx cypress run` itself. The dev server it starts in the background ends with FRI-17's process sweep after the run (D-33).

### Ownership audit (`engine/src/bartleby/ownership-audit.ts`)

```typescript
export interface Principal { name: string; uid: number; gids: readonly number[] }
export interface FsNode { uid: number; gid: number; mode: number; dev: number; kind: 'dir' | 'file' | 'symlink' | 'other' }
export interface AuditFs { lstat(p: string): FsNode | null; readdir(p: string): string[]; realpath(p: string): string | null }
export interface AuditProbe {
  principal(user: string): Principal;                 // id -u, id -G
  groupName(gid: number): string;                     // getent group
  aclPaths(root: string): string[];                   // getfacl -R -s -P --absolute-names; throws if getfacl is missing
  canWrite(user: string, path: string): boolean;      // sudo -n -u <user> /usr/bin/test -w <path>
  sudoRights(user: string): string;                   // sudo -n -l -U <user>
  lingerOn(user: string): boolean;                    // /var/lib/systemd/linger/<user> exists
  cronDenied(user: string): boolean;                  // line in /etc/cron.deny
  hasCrontab(user: string): boolean;                  // sudo -n crontab -l -u <user>
  secretFile(path: string): { owner: string; mode: number } | null;   // sudo -n stat -c '%U %a'
  processes(user: string): number[];                  // pgrep -u <user>
  gitConfigFiles(): string[];                         // git config --list --show-origin, run as mike with cwd /
  ownerPath(): string[];                              // PATH of mike's login shell, read by the probe itself
}
export type AuditRule = 'missing' | 'writable-by-worker' | 'unexpected-owner' | 'acl-present' | 'symlink-escape'
  | 'privileged-group' | 'shared-group' | 'worker-sudo' | 'worker-linger' | 'worker-cron' | 'secret-file'
  | 'worker-processes' | 'not-scanned' | 'poc-leftover';
export interface Finding { severity: 'fail' | 'warn'; rule: AuditRule; path?: string; detail: string }
export interface AuditOptions { expectIdle: boolean }

export function writableBy(n: FsNode, p: Principal): boolean;
export function runAudit(fs: AuditFs, probe: AuditProbe, opts: AuditOptions): Finding[];
export function formatReport(findings: readonly Finding[]): string;
export function realProbe(): AuditProbe;   // spawnSync with argument arrays, no shell
export function realFs(): AuditFs;
export async function main(argv: string[]): Promise<number>;   // 0 clean, 1 any fail, 2 audit error
```

`writableBy` returns true when the owner is the worker and `mode & 0o200` is set, or the group is one of the worker's groups and `mode & 0o020` is set, or `mode & 0o002` is set. A symlink's own mode is ignored. Its target is checked instead.

`runAudit` runs these checks, with `W` = `probe.principal('quickwin')`:
1. Owned trees: for each `OWNED_TREES` root, a missing root is a `missing` fail. Otherwise walk every entry recursively.
   - An entry writable by `W` is `writable-by-worker`.
   - An owner other than `mike` or root is `unexpected-owner`. This catches leftover POC files that `quickwin` owns in `bin`.
   - A symlink whose `realpath` is writable by `W`, or has a writable ancestor, is `symlink-escape`.
2. `mike`'s home: walk `/home/mike` recursively for `writable-by-worker`. A folder on another device is not entered, and is reported as `not-scanned` (warn).
3. PATH: for each `ownerPath()` folder, check the folder and each entry one level deep. For a symlink entry, also check its `realpath` target.
4. Git config: check each `gitConfigFiles()` file.
5. Ancestors: for every root and every path in steps 3 and 4, each ancestor up to `/` must not be writable by `W`.
6. ACLs: any path from `aclPaths` under the roots of steps 1 and 2 is `acl-present`. Extended ACLs can grant write access that the mode bits do not show.
7. Ground truth: run `canWrite('quickwin', p)` for each root, PATH folder, git config file and ancestor. A true result is `writable-by-worker`, with the detail "quickwin can write it (checked as quickwin)". This catches what the mode model misses.
8. Accounts:
   - `privileged-group` for each group of `W` named in the privileged list.
   - `shared-group` when `W` shares any group with `mike` other than group `quickwin`.
   - `worker-sudo` unless `sudoRights` matches `/is not allowed to run sudo/`.
   - `worker-linger` when linger is on.
   - `worker-cron` when `quickwin` is not denied cron or has a crontab.
9. Secrets: each of the two token files must exist, be owned by `quickwin`, and have mode `0600`. Otherwise it is `secret-file`. The audit never reads a token.
10. With `--expect-idle`, any `quickwin` process is `worker-processes`. This gives FRI-29 the D-33 check between runs.
11. Each existing `POC_LEFTOVERS` path is a `poc-leftover` warn. The detail says FRI-30 removes it, and v1 never runs anything there.

`main` parses `--expect-idle` and `--json`, which may be given together, in either order. Any other argument, or any probe error (for example `sudo -n` asking for a password, or `getfacl` missing), returns 2 with the message on stderr and nothing on stdout. A failed audit never looks like a clean one.

The plain-text report has one line per finding, `FAIL writable-by-worker /srv/quickwin/bin/x: <detail>`, then a count line.

With `--json`, stdout is exactly one JSON object in place of the text report. FRI-29 and FRI-30 parse it:

```typescript
export interface AuditJson { findings: Finding[]; counts: { fail: number; warn: number } }
```

The exit codes are unchanged: 0 clean, 1 any fail, 2 audit error (empty stdout).

`ownerPath()` in `realProbe()` is the output of `spawnSync('/bin/bash', ['-lc', 'printf %s "$PATH"'], { cwd: '/' })`, run as `mike`, split on `:`. The probe reads the login-shell PATH itself, so the PATH it audits does not depend on how the audit is started.

`ownership-audit.sh`: `exec /srv/quickwin/toolchains/node-22.23.4/bin/node /srv/quickwin/bin/audit/ownership-audit.js "$@"`. Provisioning, FRI-29 and FRI-30 start it as `bash /srv/quickwin/bin/ownership-audit.sh`, which is not a login shell; that is fine, because `ownerPath()` reads the login-shell PATH itself.

## Error Handling
- A script step fails → `set -e` stops provisioning with the failing command. `provision.sh` exits non-zero. Every step is safe to rerun.
- A token is rejected (wrong prefix, wrong scopes, inactive, or the Claude check fails) → the file is deleted, the step exits 1, and the reason is printed.
- The resync script is run outside a `quickwin` Ion clone → exit 2 with the reason, and nothing runs.
- Audit: findings → exit 1. A probe or argument error → exit 2.
- No silent failure is specified, with two exceptions, each kept on purpose:
  - The credential helper exits 0 with no output for a host other than gitlab.com. That is git's protocol for "no credential here", and git then fails loudly on its own.
  - `loginctl disable-linger || true` succeeds when linger was already off. The audit's `worker-linger` check confirms the end state.

## Unit Test Specifications
All tests use `node:test` and `node:assert/strict`, with `tempRoot()` for folders. Test names describe behavior.

### `writableBy` and `runAudit` (`ownership-audit.test.ts`, fake `AuditFs` and `AuditProbe`)
| Case | Setup | Expected |
|---|---|---|
| Clean layout | Trees owned by `mike`, mode 0755/0644; account facts all clean; secrets 0600 | `[]`, and `main` returns 0 |
| Worker-owned file in bin | `bin/quickwin-claude.sh` uid = quickwin | fail `unexpected-owner` and `writable-by-worker` |
| Group-writable via shared group | `toolchains/x` group quickwin, mode 0664 | fail `writable-by-worker` |
| World-writable in mike's home | `/home/mike/.bashrc` mode 0666 | fail `writable-by-worker` |
| Writable ancestor | `/srv/quickwin` owned by quickwin | fail on `/srv/quickwin` |
| Symlink out of a tree | `bin/tool` → `/srv/quickwin/work/t1/evil` | fail `symlink-escape` |
| PATH symlink target | `/usr/local/bin/x` → a quickwin-writable file | fail `writable-by-worker` naming the target |
| ACL | `aclPaths` returns `/srv/quickwin/etc/gitconfig` | fail `acl-present` |
| Ground truth disagrees | modes clean, `canWrite` true for `/srv/quickwin/etc` | fail with "checked as quickwin" |
| Privileged group | worker gids include `docker` | fail `privileged-group` |
| Shared group | worker in group `mike` | fail `shared-group` |
| Worker sudo | `sudoRights` lists a rule | fail `worker-sudo` |
| Linger, cron | linger on; no cron.deny line | fail `worker-linger`, `worker-cron` |
| Secret mode | read token mode 0644 | fail `secret-file` |
| Secret missing | Claude token file absent | fail `secret-file` |
| Idle | `--expect-idle` with process 4242 | fail `worker-processes`; without the flag, no finding |
| POC leftovers | `/srv/quickwin/mirrors` exists | warn `poc-leftover` only; `main` returns 0 |
| Other device | `/home/mike/mnt` with a different `dev` | warn `not-scanned`, not entered |
| Missing tree | no `/srv/quickwin/runs` | fail `missing` |
| Probe error | `aclPaths` throws "getfacl not found" | `main` returns 2, stderr names it |
| Bad argument | `--fix` | `main` returns 2 |
| JSON report | `main(['--expect-idle', '--json'])` with one `worker-processes` fail | stdout parses as one object holding that finding, `counts.fail` 1; exit 1 |
| JSON flags either order | `main(['--json', '--expect-idle'])`, same setup | same output and exit |
| JSON on error | `--json` and a probe error | empty stdout, exit 2, stderr names the error |
| Module imports | read compiled `ownership-audit.js` | imports only `node:*` and `./layout.js` |

### Layout (`bartleby-layout.test.ts`)
| Case | Expected |
|---|---|
| Agent PATH | no entry under `/home/`, none under `work`, every entry absolute |
| Node path | `BARTLEBY_NODE` matches FRI-7's path rule `^/[A-Za-z0-9_./@+-]+$` |
| Literals match | every `/srv/quickwin/...` and `/home/quickwin/...` literal in `bartleby/**` scripts equals a constant or a prefix of one in `layout.ts` |

### Scripts (`bartleby-scripts.test.ts`)
| Case | Expected |
|---|---|
| Syntax | `bash -n` passes for every `bartleby/**/*.sh`; `sh -n` passes for the helper; `shellcheck` too when it is on PATH (skipped with a log line otherwise) |
| No POC patterns | no script contains `umask 002`, `g+rwX`, `safe.directory`, `glab`, `/srv/quickwin/mirrors` (except in the audit's leftover list), or `2770` outside the `work` line |
| Helper answers gitlab.com | temp token file holding `glpat-test-fixture` (`gitleaks:allow`); stdin `protocol=https\nhost=gitlab.com\n\n`, args `<file> get` → `username=quickwin` and `password=glpat-test-fixture` |
| Helper ignores other hosts | `host=github.com` → empty stdout, exit 0 |
| Helper ignores store and erase | `<file> store` → no output, exit 0 |
| Helper, missing token | path does not exist → exit 1, stderr names the path |
| Resync guard | run in a temp git repo → exit 2, "runs only as quickwin" (or the path message), and no `yarn` started (PATH holds a stub `yarn` that writes a marker file; the marker is absent) |
| Stdin rule | every `ssh` line in `provision.sh` passes `-n` |
| No editor | the written gitconfig template contains `editor = true` |

## Notes
- Commit and MR title: `feat(bartleby): harden quickwin provisioning and add the ownership audit`.
- Build check: `npm --prefix engine run check`. Provisioning itself is run by Mike, and FRI-29 runs the audit live.
- Spec deviations: 03 FR-18 lists `maps` and the mirrors as `mike`-owned. D-29 and the catalog drop both, so v1 creates neither. 03 FR-3's `glab` environment variable is not provisioned (D-34).
- The Ion `.env` files hold an Auth0 test user. Agents can read them. This is the same as in the POC. They are not GitLab or Shortcut credentials, so 03 AC-1 holds.
- `quickwin`'s home lasts across runs (D-40). A hostile run could plant something there that a later task's run executes, such as a Cypress binary cache, Go build cache, corepack cache or `~/.bashrc`. Mike accepts this risk: there is no per-task home and no reset. This plan only makes the Claude binary and the PATH folders `mike`-owned, because FRI-17 runs those on every run.

## Cross-plan notes
- From FRI-7 to FRI-16 (honored): `BARTLEBY_NODE` is a `mike`-owned node that `quickwin` can run, and the audit checks it stays that way.
- Ask: to FRI-17:
  - Import the paths from `engine/src/bartleby/layout.ts`.
  - Put the runner in `bartleby/bin/`, so provisioning installs it.
  - Use `BARTLEBY_CLAUDE` and `PATH = BARTLEBY_AGENT_PATH`.
  - Set `GIT_CONFIG_GLOBAL=BARTLEBY_GIT_CONFIG` on Bartleby in place of FRI-10's `/dev/null`. Commits need the identity, and `git fetch` needs the credential helper.
  - Read the Claude token inside the runner from `WORKER_CLAUDE_TOKEN_FILE`, never on an argument list.
  - Do not start runs through `bash -l`, because `quickwin`'s `~/.profile` is writable by earlier runs.
  - Make per-run folders under `BARTLEBY_LAYOUT.runs` `mike`-owned, mode 0750, group `quickwin`.
  - Put per-task clones under `work/` with names other than `ion` and `roost`.
  - Pass `ionResyncScript: ION_RESYNC_SCRIPT` to FRI-7.
  - Copy the `.env` files from `ION_ENV_DIR`.
- Ask: to FRI-18: `mike` can read `quickwin`'s files only through group `quickwin`, and only if `quickwin` leaves them group-readable. Have the runner make the bundle group-readable, or read it through a `mike`-owned script run as `quickwin`. Never run git in `work/`.
- Ask: to FRI-29: for 03 AT-8, run `ssh -n bartleby.local bash /srv/quickwin/bin/ownership-audit.sh --expect-idle` between runs. Exit 0 with only `poc-leftover` warnings counts as a pass.
- Ask: to FRI-30: remove `POC_LEFTOVERS`, the POC files in `/srv/quickwin/bin` and `quickwin`'s `~/.local/bin/claude`. Then rerun the audit and expect no warnings.

## Code Comment Guidelines
Avoid comments in code. Details around why code was written or what it does belong in the git commit, not in the source files. Comments which are absolutely vital (security warnings, "do not edit" notes, a `gitleaks:allow` suppression marker on a fixture value) may be included in the source files. So-called 'step comments', i.e. '// initialize connection', '// provide user name', etc. should never be placed in source files. Never reference a spec, plan, or decision-record ID in a code comment, such as '// per AC-3' or '// see D-10'. The ID means nothing to a reader without that document open, and that context belongs in the plan or the git commit, not the source file. This rule applies equally to test names and descriptions (`it('...')`, `describe('...')`). Name the behavior under test, never the criterion or plan ID.

## Revision 2026-12-13
- Directive 5 (review 3 part 2): added `[core] editor = true` to `/srv/quickwin/etc/gitconfig`, with a scripts test.
- Directive 6: defined the audit's `--json` output (`AuditJson`: `findings` and `counts`), that `--expect-idle` and `--json` combine in either order, and that an audit error leaves stdout empty. Added the three JSON tests.
- Directive 7: `ownerPath()` now reads `mike`'s login-shell PATH itself through `bash -lc`; removed the claim that the wrapper runs with `bash -l`.
- D-40: the home-folder open question is settled; Mike accepts that `quickwin`'s home persists between runs.
