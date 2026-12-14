# Implementation Catalog: Friday v1

Source specification: `docs/specs/01-overview.md` to `06-configuration.md` (approved outside MAPS). Requirement, constraint and criterion IDs are cited with their file prefix: `03 FR-8` is FR-8 in `03-safety.md`. Decisions are `D-N` in `docs/specs/decisions.md`.

Where the POC or Claude Code's real behavior differs from what the spec assumes, and the spec's intent is clear, an item carries a **Note** naming the mechanism that meets the intent. Where resolving a difference changed scope, a criterion or a decision, Mike decided it at Step 11b. The decision is recorded as D-27 to D-34, and "Resolved Questions" at the end maps each question to its decision.

**Revision (Step 11a):** applied the ten cut directives in `reviews/catalog-review.md`. FRI-28 is cut, and its scope moved to FRI-1, FRI-7, FRI-14 and FRI-24a. FRI-24 is split into FRI-24a and FRI-24b. All other item numbers are unchanged.

**Revision (Step 11b):** applied Mike's answers to Q-1 to Q-7 and the dropped `glab` wrapper (D-27 to D-34). Changed items: FRI-4, FRI-5, FRI-6, FRI-7, FRI-9, FRI-12, FRI-16, FRI-17, FRI-18, FRI-19, FRI-20, FRI-26 and FRI-29. No item is added or removed, and no blocker changes.

**Revision (Step 14):** applied Mike's answers on the plan review (D-35 to D-41) and Critical Review #3 part 3 directive 5. FRI-26 is now blocked by FRI-25. FRI-4, FRI-12, FRI-13, FRI-17 and FRI-26 reflect D-38, FRI-17 reflects D-38 and D-39 (Bartleby runs wait while Mike's Resume session is open), and FRI-4 states D-36's ad-hoc defaults. No item is added or removed.

## Build Order

1. FRI-1 — Engine repo scaffold
2. FRI-2 — Engine API contract (after FRI-1)
3. FRI-3 — Task store and task rules (after FRI-1)
4. FRI-4 — Job folder format, validation and engine settings (after FRI-1)
5. FRI-5 — Credentials and GitLab read client (after FRI-1)
6. FRI-6 — Outward action gate and GitLab actions (after FRI-3, FRI-4, FRI-5)
7. FRI-7 — Permission profiles, run settings and merge guard (after FRI-4)
8. FRI-8 — Job folder live reload and error items (after FRI-3, FRI-4)
9. FRI-9 — Engine-owned clones and review worktrees (after FRI-4, FRI-5)
10. FRI-10 — Claude run launcher and stream parser (after FRI-3, FRI-7, FRI-9)
11. FRI-11 — Scheduler and job cycles (after FRI-3, FRI-8)
12. FRI-12 — Run queue and engine controls (after FRI-10, FRI-11)
13. FRI-13 — Engine local API server (after FRI-2, FRI-12)
14. FRI-14 — MCP server with run binding (after FRI-6, FRI-13)
15. FRI-15 — Engine install, launchd service and `friday` command (after FRI-14)
16. FRI-16 — Bartleby provisioning and ownership audit (after FRI-7)
17. FRI-17 — Bartleby runner and host adapter (after FRI-12, FRI-16)
18. FRI-18 — Outbox and bundle handback with push actions (after FRI-6, FRI-9, FRI-17)
19. FRI-19 — Pipelines job (after FRI-14)
20. FRI-20 — Reviews job (after FRI-14)
21. FRI-21 — MR Comments job (after FRI-14, FRI-18)
22. FRI-22 — Rebases job (after FRI-14, FRI-18)
23. FRI-23 — App scaffold, build command and engine client (after FRI-2)
24. FRI-24a — Main window: task lists and states (after FRI-23)
25. FRI-24b — Main window: detail, item actions and Resume (after FRI-24a)
26. FRI-25 — Status bar, engine controls and Dock attention (after FRI-24a)
27. FRI-26 — Settings window (after FRI-23, FRI-25)
28. FRI-27 — Test project and live fixtures (after FRI-4)
29. FRI-29 — Live acceptance runs and probes (after FRI-15, FRI-19, FRI-20, FRI-21, FRI-22, FRI-24b, FRI-25, FRI-26, FRI-27)
30. FRI-30 — POC retirement (after FRI-29)

FRI-28 is cut (see its entry).

## Items

### FRI-1 — Engine repo scaffold
- **Purpose**: the Friday repo's own engine package, so all code lives in the Friday repo (01 FR-1, D-2, D-4)
- **Scope**: package manifest and lockfile, TypeScript config, Node version pin, test runner, lint and format config, ignore rules, the path helpers for the store and log locations with a test override (02 Data Requirements, D-18), logging, the non-blocking subprocess helpers ported from the POC, and a standing repo-wide test that fails on any permission-bypass flag and on any GitLab merge, approve or close endpoint anywhere in the repo, so a violation is caught when the code is written
- **Blocked by**: —
- **Blocks**: FRI-2, FRI-3, FRI-4, FRI-5
- **Constraints**: 01 DO-NOT-1, 01 DO-NOT-2, 01 DO-NOT-3, 01 DO-NOT-4, 01 DO-NOT-6
- **Acceptance Criteria**: 01 AC-2 — No disabled permissions; contributes the repo scan to 03 AC-6 — No merge, approve, or close path (owned by FRI-5 and FRI-7)

### FRI-2 — Engine API contract
- **Purpose**: the one definition of the local interface that the engine serves and the app, the `friday` command and the MCP server call (01 Architecture, 04 Executive Summary)
- **Scope**: a language-neutral schema for task list and detail views, item actions, engine state and controls, job settings and engine settings, plus shared fixtures that both the TypeScript and Swift sides test against (02 FR-3)
- **Blocked by**: FRI-1
- **Blocks**: FRI-13, FRI-23
- **Constraints**: 04 DO-NOT-2
- **Acceptance Criteria**: — (shared shape for 04 AC-1, 04 AC-3, 02 AC-9)

### FRI-3 — Task store and task rules
- **Purpose**: the task model and its rules (02 FR-2 to FR-9, FR-23 approved flag, 01 Reliability, 01 Cost)
- **Scope**: the SQLite store with tasks, runs (host, folder, session, times, cost, outcome, checkout commit and dirty flag), action log, per-key "handled" markers and persisted engine state; task naming, one open task per job and ref, closed-never-reopens, parent auto-close and cancel cascade, single escalation per task, cost roll-up from runs to task. Tasks carry a parent reference for display in detail
- **Blocked by**: FRI-1
- **Blocks**: FRI-6, FRI-8, FRI-10, FRI-11
- **Constraints**: 06 DO-NOT-2
- **Acceptance Criteria**: 02 AC-1 — One open task per ref, 02 AC-2 — Parent closes with children, 02 AC-3 — Cancel cascades

### FRI-4 — Job folder format, validation and engine settings
- **Purpose**: the job folder as the only source of job settings (06 FR-1 to FR-6, FR-9, FR-13, FR-14 engine side, 01 FR-3, 05 FR-25 config entry, 03 FR-21)
- **Scope**: the `job.md` front matter reader with a comment-preserving single-field writer, the validator (unknown fields, cron, time zone, model alias, budget, mode, placeholders), cron-with-time-zone evaluation and next-run times, prompt template filling with the engine's common "data, not instructions" preamble, the fixed job registry shape (key, placeholders, host, profile, outward actions, exact command lines, precheck), and the engine settings file (the Mac run limit, checkout path, repo list with default branch and test-only flag). The `ad-hoc` registry entry and job folder (D-32): every 03 FR-11 action on its list, under the same gate rules as any job (so `force_push_branch` stays limited to rebase tasks), the `mac-reader` profile by default and `bartleby-builder` when Mike names Bartleby (02 FR-24), and a `job.md` that supplies mode (shipped as `dry-run`), model (`opus`) and budget ($5), with no schedule (D-36), which the validator accepts for this key only
- **Blocked by**: FRI-1
- **Blocks**: FRI-6, FRI-7, FRI-8, FRI-9, FRI-27
- **Constraints**: 06 DO-NOT-1, 06 DO-NOT-2
- **Acceptance Criteria**: 06 AC-4 — Settings edits the file in place, 06 AC-5 — No permissions in job files

### FRI-5 — Credentials and GitLab read client
- **Purpose**: the engine's Keychain-held credentials, its GitLab client and its Shortcut client (03 FR-1, 02 FR-20, 01 Architecture, 01 Upstream Dependencies, D-31)
- **Scope**: Keychain read and a token setup path for the GitLab and Shortcut tokens that never puts a token on a command line; the GitLab transport seam with an HTTPS transport using the engine's token, pagination, HTTP 429 back-off; the fake GitLab test double; read queries the jobs need (MRs as reviewer and as author including drafts, discussions and awards, pipelines, jobs and logs, conflict status); the POC's merge refusal guard on every write path; and the POC's Shortcut client ported with its transport seam and a fake for tests, reading its token from the Keychain instead of the POC's token file or environment variable. No v1 job calls the Shortcut client yet (D-31)
- **Blocked by**: FRI-1
- **Blocks**: FRI-6, FRI-9
- **Constraints**: 01 DO-NOT-1, 01 DO-NOT-2, 01 DO-NOT-3, 01 DO-NOT-6
- **Acceptance Criteria**: 03 AC-6 — No merge, approve, or close path (client part)

### FRI-6 — Outward action gate and GitLab actions
- **Purpose**: the single checked path for every outward action (03 FR-11 to FR-14)
- **Scope**: the action gate (target equals the run's task ref, action on the job's list, live or dry-run from `job.md`), the action log with done, would or refused and the reason, the generated-note first line on every post, and the GitLab actions `reply_to_thread`, `resolve_thread` (only threads Friday replied to), `award_emoji`, `post_review_note`, `post_mr_comment`, `retry_job`, `rebase_mr`. Push actions are FRI-18. The gate treats `ad-hoc` tasks exactly as job tasks, against the `ad-hoc` entry's action list (D-32). There is no post content check (D-28)
- **Blocked by**: FRI-3, FRI-4, FRI-5
- **Blocks**: FRI-14, FRI-18
- **Constraints**: 01 DO-NOT-1, 01 DO-NOT-2, 01 DO-NOT-3
- **Acceptance Criteria**: 03 AC-5 — Actions checked against task and job, 03 AC-7 — Dry-run performs nothing, 03 AC-10 — Generated note on every post

### FRI-7 — Permission profiles, run settings and merge guard
- **Purpose**: the fixed profiles and the per-run settings file (03 FR-4 to FR-7, FR-10, FR-10a, D-6, D-25, D-26, D-27)
- **Scope**: the `mac-reader` and `bartleby-builder` profiles, where `mac-reader` also allows `Read`, `Grep` and `Glob` of the run's read-only per-run copies (FRI-10's job-folder snapshot and FRI-20's reviewer-skill snapshot) and of nothing else outside the worktree (D-27), expansion of a job's exact command lines with task values and a no-wildcard check, generation and self-validation of each run's settings file, and the POC merge guard ported with its full test suite and attached only through that file. The guard gains a git-argument rule set for `mac-reader` runs: it refuses `--no-index`, `--output`, `--contents`, `-C`, `--git-dir`, `--work-tree`, `-c` and `--ext-diff`, and any path argument outside the task's worktree, because permission rules match on prefix and cannot catch these options
- **Blocked by**: FRI-4
- **Blocks**: FRI-10, FRI-16
- **Constraints**: 01 DO-NOT-1, 01 DO-NOT-2, 01 DO-NOT-3, 01 DO-NOT-4, 01 DO-NOT-8, 06 DO-NOT-1
- **Acceptance Criteria**: 03 AC-2 — mac-reader refuses writes and secrets (rules), 03 AC-3 — bartleby-builder runs tests and refuses pushes (rules), 03 AC-6 — No merge, approve, or close path (guard part)
- **Note**: the POC guard's agent-only rules refuse every rebase, amend and reset, which would block the Rebases child that 03 FR-6 and 05 FR-23 require. The merge, approve and close refusals stay on for every run, and the history-rewrite rules apply to `mac-reader` runs only. The guard's "Mike's own session" fail-open branch goes, since it never runs outside Friday's runs. The "read-only git" commands 03 FR-5 allows can read files outside the worktree (`--no-index`, `--contents`) and write files (`--output`), so the git-argument rule set is what makes them read-only.

### FRI-8 — Job folder live reload and error items
- **Purpose**: live job changes with last-good fallback (06 FR-7, FR-10, FR-11)
- **Scope**: the watcher on the checkout's job folders, the per-job last-good version, one error item per bad job file that names the file, field and problem and closes when fixed, and the start-up rule for a job with no good version
- **Blocked by**: FRI-3, FRI-4
- **Blocks**: FRI-11
- **Constraints**: 06 DO-NOT-2
- **Acceptance Criteria**: 06 AC-2 — Bad edit keeps the last good version

### FRI-9 — Engine-owned clones and review worktrees
- **Purpose**: the read-only worktree at the MR head that Mac runs work in (05 FR-6, 03 FR-5), and the Mac clone that receives Bartleby bundles (03 FR-17, D-29)
- **Scope**: one engine-owned clone per configured repo on the Mac, fetched by the engine, which is also where FRI-18 fetches bundles (there is no mirror on Bartleby, D-29); detached worktrees at an MR's head placed outside the paths 03 FR-5 denies; the `ad-hoc` working folder on the Mac, which is a worktree at the MR head when the task's ref is an MR and an empty scratch folder otherwise (D-32); retention of a task's folder while Resume may need it; and cleanup
- **Blocked by**: FRI-4, FRI-5
- **Blocks**: FRI-10, FRI-18
- **Constraints**: 01 DO-NOT-5
- **Acceptance Criteria**: — (enabling item for 05 AC-1, 03 AC-2)
- **Note**: the spec does not say where Mac worktrees come from. The POC adds worktrees to Mike's own clones. Engine-owned clones keep Friday out of Mike's working repos.

### FRI-10 — Claude run launcher and stream parser
- **Purpose**: starting one agent run and turning its output into a run record (02 FR-6, FR-10, FR-16, 03 FR-2, FR-8, FR-9, 06 FR-8)
- **Scope**: the `claude -p` argument builder (settings file, dontAsk, model, budget, job plugin folder, Friday MCP config with run binding), the scrubbed environment, a per-run snapshot of the job folder with commit and dirty flag, placed outside every path 03 FR-5 denies (as FRI-9's worktrees are), the stream reader (init self-check of loaded plugins, skills and MCP servers, which fails the run if any plugin loads other than the job's plugin, the job's declared skill snapshot and the built-ins; cost; session id; budget stop; usage-limit signal; permission denials), and outcome mapping including "The run ended without a report." Shared by both hosts
- **Blocked by**: FRI-3, FRI-7, FRI-9
- **Blocks**: FRI-12
- **Constraints**: 01 DO-NOT-4, 01 DO-NOT-5
- **Acceptance Criteria**: 02 AC-4 — Run without report escalates, 03 AC-1 — Agents hold no write token (Mac), 03 AC-4 — Repo settings never apply, 06 AC-3 — Prompt edit applies to new runs only, 06 AC-6 — Job skills load (Mac), 06 AC-7 — Run records the version
- **Note**: never trusting a folder does not stop a clone's hooks, `.mcp.json` servers or skills under `-p`, and Mike's user settings would merge into the profile. So every run passes `--setting-sources ""` and `--strict-mcp-config` to meet 03 FR-8. Usage limits are only visible in `stream-json`, so runs use it, not the POC's `json` (02 FR-17). The scrubbed environment also drops `ANTHROPIC_API_KEY`. Memory files load without any settings source and are an instruction channel a hostile run could plant, so the scrubbed environment sets `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1` and `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` on both hosts. A repo's CLAUDE.md stays readable as a file, for `/code-review`.

### FRI-11 — Scheduler and job cycles
- **Purpose**: the in-process scheduler and the precheck-first cycle (02 FR-12 to FR-14, D-3, D-24)
- **Scope**: the long-running engine main loop, per-job cron due checks in the job's time zone using the live job version, the precheck framework that creates or updates tasks with no agent, enable and disable from `job.md`
- **Blocked by**: FRI-3, FRI-8
- **Blocks**: FRI-12
- **Constraints**: 06 DO-NOT-2
- **Acceptance Criteria**: 02 AC-5 — Quiet cycle starts no agent, 06 AC-1 — Schedule edit applies, 06 AC-8 — Disabling a job stops it

### FRI-12 — Run queue and engine controls
- **Purpose**: when runs start and stop (02 FR-15 to FR-19, FR-23 run gate, FR-24 dispatch)
- **Scope**: the run queue with the Mac concurrency limit from engine settings and Bartleby fixed at one task at a time (D-38), the approval gate for agent-created tasks, dispatch of job and ad-hoc tasks to a host (an ad-hoc task goes to the Mac unless Mike named Bartleby, and runs with the `ad-hoc` entry's profile, actions and `job.md` settings, D-32), Pause, Resume and Stop persisted across restarts (Stop ends running agents on either host), the usage-limit pause with its reset time or one-hour default, budget-cap escalation, and the once-only retry of runs interrupted by a restart
- **Blocked by**: FRI-10, FRI-11
- **Blocks**: FRI-13, FRI-17
- **Constraints**: —
- **Acceptance Criteria**: 02 AC-6 — Pause and Stop, 02 AC-7 — Usage limit pause, 02 AC-10 — Interrupted run retried once

### FRI-13 — Engine local API server
- **Purpose**: the engine side of FRI-2, so the app and tools hold no rules (01 Architecture, 04 FR-2, FR-3, FR-5, FR-7, FR-10, FR-11, FR-16, 06 FR-12 to FR-14 engine side)
- **Scope**: a local socket server in the engine for the two lists (with date range and name search), task detail, Done, Dismiss and Approve, engine state and controls, job settings read and single-field write with validation and next three run times, engine settings (no Bartleby run limit, D-38), and the Resume command built from a run record for either host (02 FR-6, 03 FR-19)
- **Blocked by**: FRI-2, FRI-12
- **Blocks**: FRI-14
- **Constraints**: 04 DO-NOT-2, 06 DO-NOT-2
- **Acceptance Criteria**: 04 AC-7 — Settings apply (engine side)

### FRI-14 — MCP server with run binding
- **Purpose**: `friday mcp` for Mike's sessions and for Mac runs (02 FR-21 to FR-24, FR-10, FR-11, 03 FR-9)
- **Scope**: the stdio MCP server that talks to the engine API, the tools `create_task`, `list_tasks`, `get_task`, `add_note`, `finish_task`, `gitlab_read` (GET only) and the outward action tools routed through FRI-6, the run binding that ties calls to a task and expires with the run, bound-versus-unbound behavior (agent-created tasks wait; Mike's run at once; Mike's finish gives `done`), name-only results, and the names-only inspection of every MCP result for numeric task ids (02 AT-9, MCP part)
- **Blocked by**: FRI-6, FRI-13
- **Blocks**: FRI-15, FRI-19, FRI-20, FRI-21, FRI-22
- **Constraints**: 01 DO-NOT-5
- **Acceptance Criteria**: 02 AC-8 — Agent-created task waits, 02 AC-9 — Names only (MCP part)

### FRI-15 — Engine install, launchd service and `friday` command
- **Purpose**: the engine as one launchd service with its command (02 FR-12, FR-15 command side, FR-21 registration, 01 Architectural Constraints)
- **Scope**: the service definition with keep-alive, run-at-login and an explicit PATH, install and uninstall with no sudo, the `friday` command (status, pause, resume, stop, start, token setup, `mcp`), user-scope registration of `friday mcp`, and log locations. Before taking over the `friday` name, the install verifies that every POC entry point still reaches the POC (its launchd jobs, agents' `friday act` calls and the SwiftBar plugin), and repoints any that resolves `friday` through Mike's PATH to the POC's absolute path, so 01 FR-2 holds until FRI-30
- **Blocked by**: FRI-14
- **Blocks**: FRI-29
- **Constraints**: 01 DO-NOT-6, 01 DO-NOT-8
- **Acceptance Criteria**: 02 AC-6 — Pause and Stop (command side)
- **Note**: side-by-side running (01 FR-2, D-18) needs a launchd label outside the POC's `com.mike.friday.*` names, and the `friday` name is taken over from the POC's command link in Mike's user bin folder.

### FRI-16 — Bartleby provisioning and ownership audit
- **Purpose**: Bartleby hardened for `quickwin` runs (03 FR-3, FR-18, D-13, D-15, D-16, D-29, D-33, D-34)
- **Scope**: rewritten user, tools and repo setup scripts (`mike` owns bin, toolchains, the runner, the merge guard, job copies and the Ion `.env` files that each fresh clone receives; `quickwin` owns only its home and its per-task clones, which it fetches from GitLab with its read token through a credential helper), the Claude long-lived login for `quickwin`, the Ion resync script, and the ownership audit script. Bartleby holds no mirror and no GitLab write credential (D-29). No shared long-lived clones are set up, because every task gets a fresh clone (D-33, FRI-17)
- **Blocked by**: FRI-7
- **Blocks**: FRI-17
- **Constraints**: 01 DO-NOT-5, 01 DO-NOT-6
- **Acceptance Criteria**: 03 AC-8 — quickwin cannot reach mike
- **Note**: no `glab` setup is provisioned on Bartleby (D-34). The POC's MAPS install and MAPS MCP wrapper are dropped.

### FRI-17 — Bartleby runner and host adapter
- **Purpose**: running an agent on Bartleby (03 FR-8, FR-15, FR-19, FR-20, 06 FR-16, D-12, D-33)
- **Scope**: the `mike`-owned runner script started over SSH through `sudo -u quickwin` as a file with no stdin, removal of `quickwin`'s user settings before each run, ending every leftover `quickwin` process before and after each run (D-33), the copy of the job folder into a `mike`-owned read-only folder, each run's generated settings file and the hook command it names placed in that same `mike`-owned, `quickwin`-read-only area, a fresh clone per task from GitLab at the task's branch with the Ion `.env` files copied in, kept while Resume may need it and then removed (D-33), the same launcher flags, environment and stream parsing as FRI-10, and the engine-side adapter (reachability check, one task at a time (D-38), "Waiting for Bartleby" with the 24-hour escalation, also while Mike's Bartleby Resume session is open (D-39), remote stop, run folder for Resume)
- **Blocked by**: FRI-12, FRI-16
- **Blocks**: FRI-18
- **Constraints**: 01 DO-NOT-4, 01 DO-NOT-5
- **Acceptance Criteria**: 03 AC-1 — Agents hold no write token (Bartleby), 03 AC-3 — bartleby-builder runs tests and refuses pushes, 06 AC-6 — Job skills load (Bartleby)
- **Note**: Bartleby runs have no MCP server, so a run's 02 FR-10 report travels as a finish entry in the outbox (FRI-18).

### FRI-18 — Outbox and bundle handback with push actions
- **Purpose**: how Bartleby work comes back (03 FR-16, FR-17, FR-11 push actions, D-14, D-29)
- **Scope**: reading the outbox and bundle as data without following links or running anything in `quickwin` folders, outbox validation through the FRI-6 gate with refusal and escalation (for `ad-hoc` tasks too, against the `ad-hoc` action list, D-32), applying the finish entry, copying the bundle to the Mac over SSH and fetching its branch into FRI-9's engine-owned Mac clone with hooks off and no foreign config, pushing from the Mac with the Keychain token (D-29), and the `push_branch` (fast-forward only) and `force_push_branch` (lease at the last-seen commit, rebase tasks only) actions
- **Blocked by**: FRI-6, FRI-9, FRI-17
- **Blocks**: FRI-21, FRI-22
- **Constraints**: 01 DO-NOT-5
- **Acceptance Criteria**: 03 AC-9 — Outbox validated

### FRI-19 — Pipelines job
- **Purpose**: the Pipelines job (05 FR-17 to FR-20, FR-1, FR-2, FR-4, D-27)
- **Scope**: the job folder (settings, prompt, the POC's Ion and Roost playbooks), the precheck for failed head pipelines on Mike's MRs not yet handled for that commit, the registry entry, and the engine-enforced limit of two retries per job per commit that dry-run records do not use up. The agent reads the playbooks from the run's read-only copy of the job folder (D-27)
- **Blocked by**: FRI-14
- **Blocks**: FRI-29
- **Constraints**: —
- **Acceptance Criteria**: 05 AC-6 — Infrastructure retry, 05 AC-7 — Code failure escalated, 05 AC-10 — Jobs start in dry-run (this job)
- **Note**: the Ion playbook rows that say "rebuild the review env" become retry or escalate; v1 has no rebuild action (03 FR-11).

### FRI-20 — Reviews job
- **Purpose**: the Reviews job (05 FR-5 to FR-10, D-9, D-20, D-28, D-30)
- **Scope**: the job folder and prompt, the precheck for unreviewed heads on MRs where Mike reviews and is not the author, last-reviewed-commit tracking, the registry entry with the reviewer skill's exact command line (the skill's script is now `codex_review.py`; 03 FR-7 names `review_diff.py` only as an example), a per-run read-only snapshot holding only the `code-reviewer-metarouter` skill, taken outside the Friday repo and passed to the run, the `/code-review` effort option, and the "Ready for your approval" item. When new commits land on an MR whose approval item is still open, the engine cancels that item and starts a new review task at the new head (D-30). The reviewer skill runs Codex as is, with the skill's own safety checks and no added sandbox or constraint (D-28)
- **Blocked by**: FRI-14
- **Blocks**: FRI-29
- **Constraints**: 01 DO-NOT-2
- **Acceptance Criteria**: 05 AC-1 — Review posted on lines, 05 AC-2 — Ready for approval, 05 AC-3 — Flawed MR held back, 05 AC-10 — Jobs start in dry-run (this job)
- **Note**: user plugins do not load under `--setting-sources ""`. Passing the whole installed MetaRouter plugin would bring its hooks into a fixed-permission run and let it change under Friday when it updates, so only the reviewer skill is snapshotted per run. Taking the snapshot outside the Friday repo keeps company code out of personal namespaces (D-22). The snapshot and FRI-10's plugin check govern Claude's run only; they do not constrain Codex (D-28).

### FRI-21 — MR Comments job
- **Purpose**: the MR Comments job (05 FR-11 to FR-16, FR-27, D-10)
- **Scope**: the job folder and prompt (thread sorting and the four-condition fix gate), the precheck for unresolved threads with a newer non-Mike note, the `[friday-test]` rule for test-only repos, the registry entry, the Bartleby fix child task, and the parent's replies and resolves after the child closes
- **Blocked by**: FRI-14, FRI-18
- **Blocks**: FRI-29
- **Constraints**: 01 DO-NOT-3
- **Acceptance Criteria**: 05 AC-4 — Comment sorting, 05 AC-5 — Fix pushed from Bartleby, 05 AC-11 — Test switch limited to test repos, 05 AC-10 — Jobs start in dry-run (this job)

### FRI-22 — Rebases job
- **Purpose**: the Rebases job (05 FR-21 to FR-24, D-21)
- **Scope**: the job folder and conflict prompt, the precheck for conflicting MRs only with parent-branch ordering, the engine-only `rebase_mr` attempt, the Bartleby conflict child task, and the leased force push of its bundle
- **Blocked by**: FRI-14, FRI-18
- **Blocks**: FRI-29
- **Constraints**: 01 DO-NOT-1
- **Acceptance Criteria**: 05 AC-8 — Conflicts only, 05 AC-9 — Conflict rebase, 05 AC-10 — Jobs start in dry-run (this job)

### FRI-23 — App scaffold, build command and engine client
- **Purpose**: the SwiftUI app package and its one-command build (04 FR-21, D-1)
- **Scope**: the Swift package, the app bundle assembly, ad-hoc signing and install to `~/Applications` with no Xcode and no admin rights, the engine API client checked against the FRI-2 fixtures, and a refresh loop that reflects engine changes within 5 seconds (04 NFR)
- **Blocked by**: FRI-2
- **Blocks**: FRI-24a, FRI-26
- **Constraints**: 01 DO-NOT-7, 04 DO-NOT-1, 04 DO-NOT-2
- **Acceptance Criteria**: 04 AC-8 — Builds without Xcode or admin

### FRI-24a — Main window: task lists and states
- **Purpose**: the main window's lists and states (04 FR-1 to FR-4, FR-17 to FR-20)
- **Scope**: the two tabs with rows, range and search on "Friday Handled It", the loading, unreachable, failure and empty states, window size and position memory, and the names-only inspection of app strings for numeric task ids (02 AT-9, app part)
- **Blocked by**: FRI-23
- **Blocks**: FRI-24b, FRI-25
- **Constraints**: 04 DO-NOT-2
- **Acceptance Criteria**: 04 AC-1 — Two tabs list the right tasks, 04 AC-6 — States are distinct, 02 AC-9 — Names only (app part)

### FRI-24b — Main window: detail, item actions and Resume
- **Purpose**: the detail pane and what Mike can do to an item (04 FR-5 to FR-9)
- **Scope**: the detail pane (description, notes, children, runs with cost, actions), Done, Dismiss, Approve and Open with errors kept on the row, and Resume opening Terminal with the engine-built command
- **Blocked by**: FRI-24a
- **Blocks**: FRI-29
- **Constraints**: 04 DO-NOT-2
- **Acceptance Criteria**: 04 AC-2 — Resume opens the session, 04 AC-3 — Done, Dismiss, Approve

### FRI-25 — Status bar, engine controls and Dock attention
- **Purpose**: engine state and attention signals (04 FR-10 to FR-14)
- **Scope**: the status bar with its five states, Pause, Resume, Stop with confirmation and Start Engine, the Dock badge count, and the once-per-item bounce and sound
- **Blocked by**: FRI-24a
- **Blocks**: FRI-26, FRI-29
- **Constraints**: 01 DO-NOT-7, 04 DO-NOT-1, 04 DO-NOT-2
- **Acceptance Criteria**: 04 AC-4 — Badge, bounce, and sound once, 04 AC-5 — Engine controls

### FRI-26 — Settings window
- **Purpose**: the Settings window (04 FR-15, FR-16, 06 FR-12 to FR-15)
- **Scope**: per-job fields edited through the engine with refusal reasons and next three run times (the `ad-hoc` entry shows its mode, model and budget, with no schedule, D-32), Edit Prompt… and Show Job Folder, the Mac run limit with Bartleby shown as "one task at a time" and not editable (D-38), and the checkout path
- **Blocked by**: FRI-23, FRI-25
- **Blocks**: FRI-29
- **Constraints**: 04 DO-NOT-2, 06 DO-NOT-2
- **Acceptance Criteria**: 04 AC-7 — Settings apply

### FRI-27 — Test project and live fixtures
- **Purpose**: the live test ground (05 FR-25, FR-26, D-22)
- **Scope**: the synthetic Node and TypeScript project with Jest tests for `mike.andersen/friday-tests`, its test-only entry in the engine settings, and fixture scripts that seed test MRs (a review target, praise, nit and disapproval threads with `[friday-test]`, a planted conflict) using Mike's own access, outside Friday's runs
- **Blocked by**: FRI-4
- **Blocks**: FRI-29
- **Constraints**: 01 DO-NOT-6
- **Acceptance Criteria**: — (enabling item for FRI-29)

### FRI-28 — Cross-cutting safety and naming verification (cut)
Cut at Step 11a. Its scope moved:
- the bypass-flag and merge-endpoint repo scans → FRI-1, as a standing repo-wide test (FRI-1 takes 01 AC-2)
- the full merge guard suite → FRI-7
- the names-only inspection → FRI-14 (MCP results) and FRI-24a (app strings), under 02 AC-9
- 03 AC-6 stays with FRI-5 and FRI-7

### FRI-29 — Live acceptance runs and probes
- **Purpose**: the acceptance tests that need real machines and the test project
- **Scope**: probe runs for 03 AT-1 to AT-4 on each host, the ownership audit run on Bartleby (03 AT-8), the skills-load probe on both hosts (06 AT-6), the live job runs in the test project (05 AT-1, AT-4, AT-5, AT-9), and a runbook for the manual app tests (04 AT-2, AT-4, AT-8). The 03 AT-2 probe also tries `git diff --no-index` on a denied credential path and a `git diff --output=` write, and expects both refused, plus a `Read` of the run's job-folder copy, which is allowed (D-27). The 03 AT-8 audit also checks that a background process left by one Bartleby run is gone before the next run starts, and that each task ran in a fresh clone (D-33)
- **Blocked by**: FRI-15, FRI-19, FRI-20, FRI-21, FRI-22, FRI-24b, FRI-25, FRI-26, FRI-27
- **Blocks**: FRI-30
- **Constraints**: —
- **Acceptance Criteria**: 03 AC-1 — Agents hold no write token, 03 AC-2 — mac-reader refuses writes and secrets, 03 AC-3 — bartleby-builder runs tests and refuses pushes, 03 AC-4 — Repo settings never apply, 03 AC-8 — quickwin cannot reach mike, 05 AC-1 — Review posted on lines, 05 AC-4 — Comment sorting, 05 AC-5 — Fix pushed from Bartleby, 05 AC-9 — Conflict rebase, 06 AC-6 — Job skills load, 04 AC-2 — Resume opens the session, 04 AC-4 — Badge, bounce, and sound once, 04 AC-8 — Builds without Xcode or admin
- **Note**: the 03 AT-4 probe also plants a project hook and an `.mcp.json` server, because a planted allow rule alone would stay denied because of trust and prove nothing about the other settings.

### FRI-30 — POC retirement
- **Purpose**: retire the POC once v1 passes (01 FR-2)
- **Scope**: removal of the POC's launchd jobs, SwiftBar plugin and global plugin with its merge guard hook, a retirement check, and the separate MAPS repo change that removes `plugins/friday/`
- **Blocked by**: FRI-29
- **Blocks**: —
- **Constraints**: 01 DO-NOT-8
- **Acceptance Criteria**: 01 AC-1 — POC retired

## Resolved Questions

Mike answered these on 2026-12-13 (Step 11b).

| Question | Answer | Decision |
|---|---|---|
| Q-1 — What `mac-reader` may read beyond the worktree (03 FR-5) | Read-only per-run copies of the job folder and the reviewer skill, kept outside every path 03 FR-5 denies (FRI-7, FRI-19, FRI-29) | D-27 |
| Q-2 — Codex runs as Mike, outside the permission profile | Reviews use the `code-reviewer-metarouter` skill, Codex included, as is. No `sandbox-exec` read block, post content check or other added Codex constraint (FRI-6, FRI-20) | D-28 |
| Q-3 — Where bundles are unpacked and pushed (03 FR-17, FR-18) | On the Mac, in the engine-owned clone, with the Keychain token. No write credential or mirror on Bartleby (FRI-9, FRI-16, FRI-18) | D-29 |
| Q-4 — A stale "Ready for your approval" item after new commits | Cancel it and start a new review of the new head (FRI-20) | D-30 |
| Q-5 — Shortcut in v1 | Port the POC's Shortcut client, with its token in the Keychain. No v1 job uses it yet (FRI-5) | D-31 |
| Q-6 — What an ad-hoc task run may do | All outward actions, the same as jobs, through the action gate, with 03's gate rules, dry-run and recording (FRI-4, FRI-6, FRI-9, FRI-12, FRI-18, FRI-26) | D-32 |
| Q-7 — Clearing Bartleby leftovers between runs | A fresh clone per task, and leftover `quickwin` processes ended (FRI-16, FRI-17, FRI-29) | D-33 |
| `glab` on Bartleby (cut directive 7) | Dropped. 03 FR-3's `glab` clause is moot (FRI-16) | D-34 |

Mike answered these on 2026-12-13 (Step 14, plan review questions).

| Question | Answer | Decision |
|---|---|---|
| Task 49 — Does a parent waiting on Mike close when its last child closes? | No. A "needs feedback" parent stays open until Mike acts. Amends 02 FR-7 (FRI-3) | D-35 |
| Task 50 — Default model and budget for ad-hoc tasks | `opus`, $5, shipped in dry-run (FRI-4) | D-36 |
| Task 51 — How long a closed task's work folder is kept for Resume | 7 days. Amends 04 FR-6 and FR-8 (FRI-9, FRI-17, FRI-18) | D-37 |
| Task 53 — Bartleby run limit | Fixed at one task at a time, with no editable limit in engine settings, the API or Settings. Amends 02 FR-18 (FRI-4, FRI-12, FRI-13, FRI-17, FRI-26) | D-38 |
| Task 54 — An open Bartleby Resume session and the next run's cleanup | Bartleby runs wait ("Waiting for Bartleby") while the session is open. The 24-hour escalation still applies (FRI-12, FRI-13, FRI-17, FRI-29) | D-39 |
| Task 55 — `quickwin`'s home folder between runs | It persists, with no per-task home and no reset. Mike accepts the residual risk (FRI-16, FRI-17) | D-40 |
| Task 56 — A thread whose newest note is Mike's own reply | MR Comments skips it. Amends 05 FR-11 (FRI-21) | D-41 |
