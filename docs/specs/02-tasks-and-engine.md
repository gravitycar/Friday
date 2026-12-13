# Friday Specification: Tasks and Engine

## Document Metadata
- **Version**: 0.1.0
- **Author**: Mike Andersen
- **Created**: 2026-12-13
- **Status**: Draft
- **Related Specs**: [01-overview.md](01-overview.md), [03-safety.md](03-safety.md), [04-app.md](04-app.md)

## Executive Summary
This spec defines the engine: the task store, the scheduler, agent runs, limits, and the MCP server. Every unit of work is a task with a name, a status, and a history. Jobs create tasks on a schedule, agents work them, and Mike sees the result in the app.

## Data Model

### Jobs
- **FR-1**: A job record holds:
  - `key` (such as `reviews`) and a display `name`.
  - `enabled` and `mode` (`dry-run` or `live`).
  - The schedule: an interval in seconds, or a daily time with a time zone.
  - Working hours: days and a start and end time, in local time.
  - The prompt template, the permission profile (see 03), the model, and the budget per run in US dollars.
  - The outward actions the job may request (see 03 FR-11).

  Job definitions ship in the repo. Mike's changes to schedule, hours, mode, model, and budget are stored in the engine and survive a repo update.

### Tasks
- **FR-2**: A task record holds:

| Field | Meaning |
|---|---|
| `id` | Integer, internal only |
| `name` | Human name, see FR-3 |
| `job` | The job key, or `ad-hoc` for a task from Ask Friday |
| `ref` | The thing the task is about, such as `metarouter/ion!4657` or `sc-47293` |
| `parent_id` | The parent task, or empty |
| `status` | See FR-5 |
| `description` | Short human description, up to 4,000 characters |
| `notes` | Outcome notes and open questions, up to 32,000 characters |
| `prompt` | The prompt the next run gets, up to 1 MB |
| `created_by` | `job`, `mike`, or `agent` |
| `approved` | Whether Mike approved an agent-created task (FR-23) |
| `cost_usd` | Total cost of all its runs |
| `created_at`, `updated_at`, `closed_at` | Timestamps |

- **FR-3**: Every task has a name made of its job, its ref, and a short subject, such as "Rebase ion!4657, archive server". Friday refers to tasks by name in every message, note, and MCP result. The numeric id never appears in the app or in an agent's text to Mike.
- **FR-4**: At most one open task exists per job and ref. When a job finds work on a ref that already has an open task, it adds the new facts to that task. It does not create a second task.

### Runs
- **FR-5**: Task statuses are `new`, `in progress`, `needs feedback`, `done-auto`, `done`, and `cancelled`.
  - `done-auto` means Friday closed the task without Mike. `done` means Mike closed it, or Mike took part in it.
  - `done-auto`, `done`, and `cancelled` are closed. A closed task never reopens. New work on the same ref becomes a new task.
- **FR-6**: A run record holds the task, the host (`mac` or `bartleby`), the working folder, the Claude session id, the start and end times, the cost, and the outcome. The Resume command is built from the run record, never stored as text.

## Task Rules
- **FR-7**: A parent task cannot close while any child is open. When the last child closes, the engine closes the parent: `done-auto` if every child is `done-auto`, otherwise `done`.
- **FR-8**: Cancelling a parent cancels its open children.
- **FR-9**: One task has at most one open escalation. When an agent has several questions, it lists them all in the task's notes, and the task shows as one item in "Friday Needs Me".
- **FR-10**: A run ends by reporting through the MCP tool `finish_task`, with a status of `done-auto` or `needs feedback` and its notes. A run that ends without that report sets the task to `needs feedback`, with the note "The run ended without a report."
- **FR-11**: When Mike resumes a task's session and the work then finishes, that session closes the task through `finish_task`, and the status becomes `done`. Mike can also close a task from the app.

## Scheduler
- **FR-12**: The engine runs as one launchd service in Mike's account. It starts at login, and launchd restarts it if it exits.
- **FR-13**: For each enabled job, the scheduler starts a cycle when the schedule is due and the time is inside the job's working hours.
- **FR-14**: Each cycle starts with a precheck in engine code, with no agent. The precheck reads GitLab, finds what changed since the last cycle, and creates or updates tasks. A cycle that finds nothing new starts no agent.
- **FR-15**: Mike can **Pause**, **Resume**, and **Stop** the engine from the app and from the `friday` command:
  - Pause: no new cycles or runs start. Running agents finish.
  - Stop: as Pause, and the engine also ends every running agent. Their tasks go to `needs feedback` with the note "Stopped by Mike."
  - Resume: cycles start again.

  The paused or stopped state survives an engine restart.

## Limits
- **FR-16**: Each run has the job's budget cap. A run that hits the cap ends, and its task goes to `needs feedback` with the cost in the note.
- **FR-17**: When Claude reports a usage limit, the engine pauses all new runs until the reset time Claude reports, or for one hour if it reports none. The app shows "Paused for usage until <time>". The engine does not retry before then.
- **FR-18**: The engine limits concurrent runs: 2 on the Mac and 1 on Bartleby by default, editable in Settings. Tasks over the limit wait as `new`.
- **FR-19**: When the engine starts and finds runs that were in progress when it stopped, it retries each task once. If the retry also fails, the task goes to `needs feedback`.
- **FR-20**: When GitLab returns HTTP 429, the engine waits for the time in `Retry-After`, or 60 seconds if there is none, before its next GitLab call.

## MCP Server
- **FR-21**: The `friday mcp` command is a stdio MCP server that talks to the engine. It is registered at user scope for Mike's own sessions. The engine also passes it to each Mac run, bound to that run's task (see 03 FR-9).
- **FR-22**: The MCP tools are:

| Tool | Who | Purpose |
|---|---|---|
| `create_task` | Mike, agents | Ask Friday: create an ad-hoc task with a name, description, and prompt |
| `list_tasks`, `get_task` | Mike, agents | Find tasks by name or status |
| `add_note` | Mike, agents | Add to a task's notes |
| `finish_task` | Mike, agents | Close a task or escalate it (FR-10) |
| `gitlab_read` | agents | Read a GitLab API path, GET only |
| Outward actions | agents | See 03 FR-11 |

- **FR-23**: A task that an agent creates waits as `new` with `approved` false. It shows in "Friday Needs Me" with Approve and Dismiss, and it does not run until Mike approves it. A task that Mike creates runs at once.
- **FR-24**: An ad-hoc task runs on the Mac with the `mac-reader` profile, unless Mike names Bartleby when he creates it. Then it uses `bartleby-builder`.

## Data Requirements
- The store is SQLite at `~/Library/Application Support/Friday/friday.db`. Logs go to `~/Library/Logs/Friday/`. Neither path is the POC's `~/.friday/`, so the POC and v1 can run side by side.
- v1 keeps all tasks and runs. The app filters by date.

## Acceptance Criteria
1. **AC-1 — One open task per ref**: Two cycles that find the same MR create one task, and the second cycle's facts appear in its notes. **Owner:** MAPS
2. **AC-2 — Parent closes with children**: A parent with two children closes itself when the second child closes, as `done-auto` only when both children are `done-auto`. **Owner:** MAPS
3. **AC-3 — Cancel cascades**: Cancelling a parent cancels its open children and leaves closed children unchanged. **Owner:** MAPS
4. **AC-4 — Run without report escalates**: A run that exits without calling `finish_task` leaves its task in `needs feedback` with the note "The run ended without a report." **Owner:** MAPS
5. **AC-5 — Quiet cycle starts no agent**: A cycle whose precheck finds nothing new starts no Claude process. **Owner:** MAPS
6. **AC-6 — Pause and Stop**: Pause lets a running agent finish and starts nothing new. Stop ends the running agent and escalates its task. Both survive an engine restart. **Owner:** MAPS
7. **AC-7 — Usage limit pause**: A simulated usage-limit event pauses all new runs until the reported reset time. **Owner:** MAPS
8. **AC-8 — Agent-created task waits**: A task created by an agent does not run until Mike approves it. A task created by Mike runs at once. **Owner:** MAPS
9. **AC-9 — Names only**: No app text and no agent-facing MCP result contains a task's numeric id. **Owner:** MAPS **Scope:** cross-cutting
10. **AC-10 — Interrupted run retried once**: After an engine restart, an interrupted task is retried once, and a second failure escalates it. **Owner:** MAPS

## Acceptance Tests
1. **AT-1 — One open task per ref** — **Verifies**: AC-1 — **Method**: automated test — **Expected**: two prechecks with the same MR give one task.
2. **AT-2 — Parent closes with children** — **Verifies**: AC-2 — **Method**: automated test — **Expected**: the parent's status follows FR-7 for both cases.
3. **AT-3 — Cancel cascades** — **Verifies**: AC-3 — **Method**: automated test — **Expected**: open children are cancelled, closed ones unchanged.
4. **AT-4 — Run without report** — **Verifies**: AC-4 — **Method**: automated test with a fake agent that exits — **Expected**: the task is `needs feedback` with the note.
5. **AT-5 — Quiet cycle** — **Verifies**: AC-5 — **Method**: automated test with a fake GitLab — **Expected**: zero agent starts.
6. **AT-6 — Pause and Stop** — **Verifies**: AC-6 — **Method**: automated test with a fake agent — **Expected**: behavior per FR-15, and the state survives a restart.
7. **AT-7 — Usage limit** — **Verifies**: AC-7 — **Method**: automated test that feeds a rate-limit event — **Expected**: no run starts before the reset time.
8. **AT-8 — Agent-created task** — **Verifies**: AC-8 — **Method**: automated test through the MCP server, with and without a run binding — **Expected**: behavior per FR-23.
9. **AT-9 — Names only** — **Verifies**: AC-9 — **Method**: inspection of app strings and MCP results — **Expected**: no numeric task id.
10. **AT-10 — Interrupted run** — **Verifies**: AC-10 — **Method**: automated test — **Expected**: one retry, then `needs feedback`.

## Open Questions
None.

## Version History

| Version | Date | Author | Changes |
|---------|------|--------|---------|
| 0.1.0 | 2026-12-13 | Mike Andersen | Initial draft |
