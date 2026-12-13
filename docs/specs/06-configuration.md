# Friday Specification: Configuration

## Document Metadata
- **Version**: 0.1.0
- **Author**: Mike Andersen
- **Created**: 2026-12-13
- **Status**: Draft
- **Related Specs**: [02-tasks-and-engine.md](02-tasks-and-engine.md), [04-app.md](04-app.md), [05-v1-jobs.md](05-v1-jobs.md)

## Executive Summary
Mike changes how Friday works by editing plain files in his Friday repo checkout. Each job is a folder that holds its settings, its prompt, and its skill files. The engine reads the folders live, checks every edit, and keeps the last good version when an edit is wrong. The Settings window edits the same files, so there is one source of truth.

## User Story
As Mike, I want to turn jobs on and off, change when they run, and change their prompts and skills, so that I can tune Friday without a code change.

## Functional Requirements

### Job folders
- **FR-1**: Each job is a folder at `jobs/<key>/` in the Friday repo checkout:

| Path | Contents |
|---|---|
| `job.md` | Front matter with the job's settings, and a body with the prompt template |
| `skills/` | Skill files the job's agents load. Optional |
| `playbooks/` | Reference files for the prompt, such as the CI playbooks. Optional |

- **FR-2**: The front matter of `job.md` holds these fields:

| Field | Meaning | Example |
|---|---|---|
| `name` | Display name | `Reviews` |
| `enabled` | Whether the job runs | `true` |
| `mode` | `dry-run` or `live` | `dry-run` |
| `schedule` | A five-field cron line | `*/30 7-17 * * 1-5` |
| `timezone` | An IANA time zone for the cron line | `America/Los_Angeles` |
| `model` | A Claude model alias | `opus` |
| `budget_usd` | Budget per run | `5` |
| `options` | Job-specific settings, such as the review effort or the retry limit | `{review_effort: high}` |

- **FR-3**: The prompt template is the body of `job.md`. It may use the placeholders that its job defines, such as `{{mr_url}}` or `{{threads}}`. The engine fills them in for each task.
- **FR-4**: A job's permission profile, its outward actions, and its exact command lines are in engine code, not in the job folder. Changing them needs a code change.
- **FR-5**: The job keys are fixed in engine code. A folder with an unknown key is reported as an error and ignored. A new job is a code change.

### Live reload
- **FR-6**: Settings names the path of the Friday repo checkout. The default is `~/projects/Friday`.
- **FR-7**: The engine notices a changed job file within 10 seconds. The new version applies from the job's next cycle.
- **FR-8**: A run keeps the version of the prompt and skills it started with. Each run record stores the checkout's commit and whether the job folder had uncommitted changes.

### Validation
- **FR-9**: The engine checks every changed `job.md`:
  - The front matter parses, and has no unknown field.
  - `schedule` is a valid five-field cron line, and `timezone` is a known time zone.
  - `model` is a known alias, and `budget_usd` is a number above 0.
  - `mode` is `dry-run` or `live`.
  - The prompt uses only placeholders that its job defines.
- **FR-10**: When a check fails, the job keeps running with its last good version. One error item for that job appears in "Friday Needs Me". It names the file, the field or line, and the problem. When Mike fixes the file, the engine closes the item.
- **FR-11**: When the engine starts and a job has no good version, that job does not run. Its error item explains why.

### Settings window
- **FR-12**: The Settings window shows each job's `enabled`, `mode`, `schedule`, `timezone`, `model`, and `budget_usd`. Mike can edit each one.
- **FR-13**: The Settings window writes a change into the job's `job.md`. It changes only that field. The body, the other fields, and any comments stay as they were.
- **FR-14**: The Settings window refuses an invalid value before it writes, with the reason. It also shows the next 3 times the schedule will run, in local time.
- **FR-15**: Each job in Settings has **Edit Prompt…**, which opens `job.md` in Mike's default editor, and **Show Job Folder**, which opens the folder in Finder.

### Bartleby
- **FR-16**: Before a Bartleby run, the engine copies the job's folder to Bartleby, into a folder that `mike` owns and `quickwin` can only read (03 FR-18). The run uses that copy.

## Explicit Constraints (DO NOT)
- **DO-NOT-1**: Do NOT let a job file set a permission profile, an outward action, or an exact command line — those change only in code.
- **DO-NOT-2**: Do NOT keep a second copy of job settings in the engine's store — `job.md` is the only source.

## Risks and Mitigations

| ID | Risk | Probability | Impact | Mitigation |
|----|------|-------------|--------|------------|
| RISK-1 | Switching branches in the Friday repo changes the live jobs | Med | Low | Run records store the commit. Mike keeps `main` checked out while Friday runs, or uses a separate worktree for Friday changes |
| RISK-2 | A run cannot load a job's skill files, because clones are never trusted | Med | Med | Probe before the build. The expected way is to pass the job's `skills/` to `claude` as a local plugin folder |

## Acceptance Criteria
1. **AC-1 — Schedule edit applies**: A changed `schedule` in `job.md` takes effect at the next cycle, with no engine restart. **Owner:** MAPS
2. **AC-2 — Bad edit keeps the last good version**: A `job.md` with an invalid cron line keeps the job on its previous schedule, raises one error item naming the problem, and closes the item when fixed. **Owner:** MAPS
3. **AC-3 — Prompt edit applies to new runs only**: A prompt edit applies to the next run, and a run in progress keeps its original prompt. **Owner:** MAPS
4. **AC-4 — Settings edits the file in place**: Changing `model` in Settings changes only that field in `job.md`, and the body and comments are unchanged. **Owner:** MAPS
5. **AC-5 — No permissions in job files**: A `job.md` that adds a field for a profile, an action, or a command line fails validation. **Owner:** MAPS
6. **AC-6 — Job skills load**: A run loads the skill files in its job's `skills/` folder, on the Mac and on Bartleby. **Owner:** MAPS
7. **AC-7 — Run records the version**: Each run record holds the checkout's commit and a flag for uncommitted changes. **Owner:** MAPS
8. **AC-8 — Disabling a job stops it**: Setting `enabled: false` stops new cycles of that job from the next tick. **Owner:** MAPS

## Acceptance Tests
1. **AT-1 — Schedule edit** — **Verifies**: AC-1 — **Method**: automated test with a fake clock — **Expected**: the new cron line decides the next cycle.
2. **AT-2 — Bad edit** — **Verifies**: AC-2 — **Method**: automated test — **Expected**: the old schedule stays, and one error item opens and closes.
3. **AT-3 — Prompt edit** — **Verifies**: AC-3 — **Method**: automated test with a fake agent — **Expected**: the running run's prompt is unchanged, and the next run's prompt is new.
4. **AT-4 — In-place edit** — **Verifies**: AC-4 — **Method**: automated test on a `job.md` with comments — **Expected**: a diff of one line.
5. **AT-5 — No permissions in job files** — **Verifies**: AC-5 — **Method**: automated test — **Expected**: validation fails with an unknown-field error.
6. **AT-6 — Skills load** — **Verifies**: AC-6 — **Method**: automated probe run on each host with a test skill — **Expected**: the agent reports the skill's marker text.
7. **AT-7 — Version recorded** — **Verifies**: AC-7 — **Method**: automated test — **Expected**: the commit and the flag in the run record.
8. **AT-8 — Disable** — **Verifies**: AC-8 — **Method**: automated test — **Expected**: no further cycles.

## Open Questions
None.

## Version History

| Version | Date | Author | Changes |
|---------|------|--------|---------|
| 0.1.0 | 2026-12-13 | Mike Andersen | Initial draft |
