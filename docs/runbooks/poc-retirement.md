# Retiring the Friday POC

Run this once, only after the v1 acceptance report says `Verdict: ready` and every manual box is ticked (see `v1-acceptance.md`). The commands delete the POC's scheduled jobs, SwiftBar plugin, Claude plugin, worktrees and state folder, and the POC leftovers on Bartleby. Each one prints a plan first and changes nothing until you add `--yes`.

All commands run from `engine/` in the Friday checkout:

    npm run retire-poc -- <command> [options]

Exit 0 means done and passing. Exit 1 means refused, failed, or a check failed. Exit 2 is a usage error. Every step is safe to run again.

## Steps

1. `npm run retire-poc -- plan`
   Prints the acceptance session it relies on and a numbered list of what would be removed. Check the session name and the list. Refuses with "No acceptance report" or "not ready" if the gate fails.

2. `friday pause`, then wait until `friday status` shows no running agent.

3. `npm run retire-poc -- mac`, read the plan, then `npm run retire-poc -- mac --yes`.
   Refuses first if v1 is not installed or not answering, a POC run is live, the POC folder looks wrong, or the Shortcut token is not in the Keychain. Store it with `friday token setup shortcut`, or pass `--drop-shortcut-token` to discard it. Then it:
   - unloads and deletes the `com.mike.friday.*` launchd jobs;
   - deletes the Friday SwiftBar plugin (and unsets SwiftBar's plugin folder and quits SwiftBar if that folder held only Friday);
   - uninstalls `friday@mike-maps` (the global merge guard hook), removes the `mike-maps` marketplace if it lists only Friday, and deletes the plugin data folders;
   - removes the POC's worktrees from your clones and prunes them;
   - archives `state.db`, `config.json` and `logs/` into `~/Library/Application Support/Friday/poc-archive/<stamp>/`, deletes `shortcut-token`, and removes `~/.friday`.
   `~/.local/bin/friday` keeps forwarding POC commands until step 7.

4. `npm run retire-poc -- bartleby`, then `npm run retire-poc -- bartleby --yes`.
   Requires the engine paused and idle. Expect `removed <path>` or `absent <path>` lines, then `Bartleby audit: clean.`. The script refuses if `quickwin` has running processes.

5. `friday resume`.

6. The MAPS change (a separate MR in the MAPS repo, `github.com/gravitycar/mike_agentic_programming_system`). Do not make it from this repo.
   - `git rm -r plugins/friday`.
   - Delete `.claude-plugin/marketplace.json` and the then-empty `.claude-plugin/`. It lists only `friday`.
   - `package.json`: remove the `build:friday` and `test:friday` scripts. Dependencies stay, because MAPS's own server uses `better-sqlite3`.
   - `CLAUDE.md`: remove the Friday and Quick Wins status lines, the two tree lines and the `13-friday.md` table row. Add one line under status: "Friday moved to its own repo, github.com/gravitycar/Friday, in December 2026." Keep the spec list lines.
   - `docs/specs/13-friday.md` and `14-quick-wins.md`: keep them (Friday's 01 References cite them). Set `Status: Retired` and add one line naming the Friday repo.
   - `.claude/commands/maps.md` stays as it is.
   - Verify: `npm test` passes, and `git grep -n "plugins/friday"` matches only the two retired specs.
   - Title: `chore: remove the Friday POC plugin, which now lives in its own repo`.
   Merge it, then pull `main` in the MAPS checkout.

7. `npm run retire-poc -- finish`, then `npm run retire-poc -- finish --yes`.
   Fetches the MAPS checkout and refuses unless `origin/main` no longer has `plugins/friday`, or if the checkout still tracks POC files. Removes the ignored leftovers (such as `plugins/friday/dist/`), reinstalls the `friday` command with no POC forwarding, and runs the checks.

8. `npm run retire-poc -- check` at any time (`--no-bartleby` skips the Bartleby audit, which then counts as a fail). Results are saved in `~/Library/Application Support/Friday/retirement/check-<stamp>.json`. Expected: every line `pass`:
   `launchd-plists`, `launchd-loaded`, `swiftbar`, `claude-plugin`, `no-global-guard`, `command`, `poc-audit`, `poc-home`, `poc-worktrees`, `maps-tree`, `bartleby`, `engine`.

## Afterwards

- Optional: `brew uninstall --cask swiftbar`.
- Remove any `needs-mike` or `bot-gave-up` labels the POC left on open merge requests by hand; v1 has no label action.
- The `~/.claude.json` project entries for old `~/.friday/work/` folders are Claude's own history and are left alone.
- The POC archive stays until you delete it.
