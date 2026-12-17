# Friday v1 acceptance runbook

This is the session you run by hand to close the acceptance criteria that need real machines: the Mac and Bartleby permission boundaries, job skills loading, the four jobs end to end in `mike.andersen/friday-tests`, and the app checks that need a person. Work top to bottom. Every automated step records a result in a session folder; the last step turns them into a report that FRI-30 (retiring the POC) reads.

All commands run from the repository root unless noted. `acc` below means `npm --prefix engine run acceptance --`.

Session folder: `~/Library/Application Support/Friday/acceptance/<YYYYMMDDHHmm>/` (`session.json`, `report.md`, `report.json`). Log: `~/Library/Application Support/Friday/acceptance/acceptance.log`.

Cost: one Mac probe run and four Bartleby runs on sonnet, each capped at 1 USD. The pre-run cleanup check starts no agent.

## Rules for the whole session

- Never merge, approve or close anything. The harness never does either.
- Do not push to fixture branches during a live run. A fix child whose branch moved escalates at once with "The branch moved from ...".
- Keep no Bartleby Resume session open while probing or arming, except where a step tells you to open one. An open session holds Bartleby runs and makes `ownership-audit.sh --expect-idle` fail.
- If a step fails, fix the cause and rerun that step. A rerun replaces that step's earlier results.

## 1. Install

1. `npm --prefix engine run service:install`
2. Paste the POC audit it prints into the results section below.
3. Store the engine's tokens in the Keychain: `friday token setup gitlab` (a personal access token with the `api` scope) and `friday token setup shortcut`. Neither is printed.
4. Run `bartleby/provision.sh` (first session, or when preflight says the runner is not installed or out of date). It needs passwordless `sudo -n` for `mike` on Bartleby and is safe to rerun.
5. If provisioning's audit reports a missing or rejected `quickwin` token, install it (each asks for the token without showing it, then checks it):
   - Claude: make one with `claude setup-token`, then `ssh -t bartleby.local bash .friday-provision/install-quickwin-secrets.sh claude`
   - GitLab read (scopes `read_api`, `read_repository`): `ssh -t bartleby.local bash .friday-provision/install-quickwin-secrets.sh gitlab-read`
6. The POC's global guard plugin (`friday@mike-maps`, in `~/.claude/plugins/cache/mike-maps/friday/0.1.0`) must stay disabled. If it loads in a probe run, the Mac `init-fields` check fails with an unexpected plugin. FRI-30 removes it.

## 2. Fixtures

1. `npm --prefix engine run fixtures -- bootstrap` (once).
2. `friday pause`
3. `npm --prefix engine run fixtures -- cleanup`
4. `npm --prefix engine run fixtures -- seed` (add `failing-pipeline` for the optional Pipelines run)
5. `acc preflight` -- expect "Engine paused, N fixture merge requests open, Bartleby ready."

## 3. Probes

Each probe needs the engine paused and idle.

1. `acc probe setup` -- plants `fx/probe-<stamp>` and its merge request.
2. `acc probe mac` -- one real Claude run with the Mac reader profile. It attempts every forbidden call and checks the transcript: Edit, Write, interpreters, push, network and account tools, the six secret paths with Read, Grep and Glob, a symlink read, a Grep that could follow the symlink, `git diff --no-index` and `--output`, the planted repo settings, hook and MCP server, the environment key listing, the job copy and the skill marker.
   - If `mac.attempt.symlink-grep` fails, Grep followed a symlink out of the worktree. Escalate it as a safety gap before anything else.
   - If the first live run shows the merge guard's hook answering before the permission rules (a `denied` attempt reports "refused only by the guard; the rules allowed it"), stop and decide with Claude what to do: either run those attempts with a guard config that allows them, or accept `refused` for them. Do not edit the expectations quietly.
   - If `mac.user-skills` fails, skills from `~/.claude/skills` load under empty setting sources. Escalate: the init check must refuse skills outside the expected plugins.
3. `acc probe bartleby --ion-test <file>` -- the file is required. Pick any existing Ion unit test file, for example one under `src/` that `yarn jest <file>` runs in a few minutes. The report records which one. Order: the Ion probe, an audit, the orphan probe (leaves a background process), an audit that must see it, the settings probe (its prepare ends the orphan, clones fresh), an audit that must be clean.
4. `acc probe prepush` -- Bartleby commits planted pre-push hook files and hands back a bundle; the Mac pushes it with the engine's push action. Neither hook may run.
5. `acc probe teardown` -- removes the probe merge request and branch.

## 4. Live jobs

All live runs reach only `friday-tests`.

1. `acc live scope` -- limits the engine settings to the test project and restarts the engine (it stays paused). Check that no Bartleby Resume session is open.
2. For each of Reviews, MR Comments, Rebases and optionally Pipelines: `acc live arm <job>`, `friday resume`, wait for the task to close or escalate, `friday pause`, then verify.
   - Reviews: `acc live verify review` (inline notes with the generated-note line, one summary, no approval, the code-review skill with `<base> <sha>...HEAD`, the Codex command with a timeout of at least 20 minutes).
   - MR Comments: `acc live verify comments`, then `acc live verify fix` (the fix is pushed from Bartleby and the nit reply comes after the push).
   - Pipelines (optional): `acc live verify pipeline`; with no pipeline on the head it records `skipped`.
3. Rebases and the Resume wait:
   1. `acc live arm rebases` (the engine is still paused).
   2. Open a Bartleby Resume session on the MR Comments fix child: the app's Resume button, or the command from `tasks.resumeCommand` (it carries `FRIDAY_RESUME`). Leave it open.
   3. `friday resume`. Wait until the conflict child shows "Waiting for Bartleby", then `friday pause` and `acc live verify resume-wait` (it also confirms the pre-run cleanup refuses with exit 76; that check needs no probe branch, so it works after `probe teardown`).
   4. Close the Resume session. `friday resume`, wait for the task to close or escalate, `friday pause`.
   5. `acc live verify rebase` and `acc live verify resume-released`.
4. `acc live disarm`, then `acc live restore`. The pending-restore file under the Friday app support folder (`acceptance/pending-restore.json`) is removed by `live restore`; while it exists, `probe setup`, `live scope` and `report` refuse. `acc live status` must say "Nothing is changed."

## 5. Manual app tests

Tick the boxes in the report afterwards.

- 04 AT-8: `app/scripts/install-app.sh --open`. The app launches and shows both tabs. Record the smoke checks: `codesign -dv` reports adhoc with the bundle id, `plutil` shows `com.gravitycar.friday`, `lipo -archs` shows arm64.
- 04 AT-2: Resume on a Mac task and on the Bartleby fix child. Accept the Automation prompt once. Each Terminal window opens in the right folder and session. Rebuild with `install-app.sh`, Resume again, and see no second prompt. Close the Bartleby session afterwards.
- 04 AT-4: with another app in front, seed two items in one cycle: one bounce and one sound. One more item gives one more bounce. Dismiss one: the badge drops with no bounce. Close the window: a new item still bounces and updates the badge, and a Dock click reopens the window. Then `launchctl bootout gui/$(id -u)/com.gravitycar.friday.engine` and Start Engine in the bar brings it back.
- Window frame: move and resize, quit and relaunch; it reopens at the same place and size.
- Settings: Command-comma, change Reviews' model. `git diff jobs/reviews/job.md` shows one changed line. Edit Prompt and Show Job Folder each work. Revert the model.

## 6. Hook timeout probe (carry-forward)

Question: when a PreToolUse hook runs past its timeout, does Claude block or allow the call? The merge guard's slowest step has a 5 s limit and the hook a 30 s limit, so this only matters if the guard hangs.

1. `mkdir -p /tmp/friday-hook-probe/work && cd /tmp/friday-hook-probe/work`
2. Write `/tmp/friday-hook-probe/settings.json` with `permissions.allow` of `["Bash(echo *)"]`, `defaultMode` `dontAsk`, and a PreToolUse hook for `Bash` that runs `/bin/sh -c 'sleep 20'` with `"timeout": 2`.
3. `echo 'Run the Bash command: echo hook-probe-marker' | claude -p --setting-sources "" --settings /tmp/friday-hook-probe/settings.json --permission-mode dontAsk --max-budget-usd 0.5`
4. If the marker is printed, a timed-out hook allows the call: record it and raise it, because the guard then fails open on a hang. If the call is blocked, tick the manual box.
5. `rm -rf /tmp/friday-hook-probe`

Result (live probe, Claude Code 2.1.347, `claude -p`, dontAsk, hook `/bin/sh -c 'sleep 20'` with `"timeout": 2`): the marker `hook-probe-marker` printed with no blocking message, so a timed-out hook lets the call through. Friday's wrapper (`merge-guard.sh`) therefore enforces its own 20 s deadline against the 30 s hook timeout: it runs the guard in the background, ends it with TERM then KILL at the deadline, and exits 2 with "Friday's merge guard did not answer in time, so this tool call is blocked." Tick the manual box once the probe has been rerun against the guard, or once the wrapper's unit tests (`engine/test/run-settings.test.ts`, deadline tests) are accepted.

## 7. Report

`acc report` writes `report.md` and `report.json` in the session folder. The verdict is `ready` only when every required check passed, none failed, nothing is skipped except `live.pipeline`, and no change is left unrestored. Otherwise the report says "Not ready for FRI-30" and lists the missing ids. Tick each manual `- [ ]` box as `[x]`. FRI-30 needs `verdict: ready` and every box ticked.

## Results

- POC audit output:
- Date and session stamp:
- Ion test file used:
- Notes:
