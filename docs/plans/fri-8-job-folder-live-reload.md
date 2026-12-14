# Implementation Plan: FRI-8 — Job folder live reload and error items

## Executive Summary
Mike edits job files while Friday runs. This plan builds the part of the engine that notices those edits within a few seconds, checks them, and keeps each job running on its last good version when an edit is wrong. A wrong edit raises one item in "Friday Needs Me" that says which file, which field or line, and what is wrong. The engine closes that item by itself once Mike fixes the file. A job that has no good version when the engine starts does not run, and its item says so.

## Spec Context
06 FR-7 asks for job changes to be noticed within 10 seconds and applied from the next cycle. 06 FR-10 and FR-11 define the last-good fallback, the single error item and the start-up rule. FRI-4 supplies the reading and checking (`scanJobFolders`, `loadJob`, `JobLoadResult`), and FRI-3 supplies the task store the error items live in. FRI-11's scheduler, FRI-6's gate (through a `ModeSource`), FRI-10's launcher and FRI-13's API read the live jobs from this item.

Catalog item: FRI-8 — Job folder live reload and error items
Specification section: 06 FR-5 (report unknown folders), FR-7, FR-10, FR-11; 02 FR-9 (one item per task)
Acceptance criteria addressed: 06 AC-2 — Bad edit keeps the last good version

Constraints observed:
- 06 DO-NOT-2 (no second copy of job settings in the store): the last good `JobFile` is held only in engine memory, in `JobLibrary`. Nothing about job settings is written to SQLite. Error items store only the problem text in their description and notes. The memory copy is what 06 FR-10 requires, it is lost on restart (which is why 06 FR-11 exists), and a test checks that the store's tables hold no job setting after a reload.
- 06 DO-NOT-1: not touched. The library only uses FRI-4's validator, which refuses permission fields.
- 01 DO-NOT-1 to DO-NOT-8: not touched. No GitLab call, no agent, no secret, no install.

## Dependencies
- Blocked by: FRI-3 (`Store`, `TaskStore.create`, `openFor`, `appendNote`, `close`, `testStore()`), FRI-4 (`scanJobFolders`, `loadJob`, `JobFile`, `JobLoadResult`, `JobFileProblem`, `JobFolderScan`, `loadEngineSettings`, `resolvedCheckout`, `EngineSettingsFile`, `makeCheckout`, `REVIEWS_JOB_MD`).
- Uses: FRI-6's `ModeSource` and `JobModeUnavailableError` (`engine/src/actions/mode-source.ts`, `errors.ts`); FRI-2's `JobKey`, `JobProblem`; FRI-1's `Logger`, `tempRoot()`. If FRI-6 is not built yet, build it first: it is blocked only by FRI-3, FRI-4 and FRI-5.
- Blocks: FRI-11. FRI-10, FRI-12 and FRI-13 use it too.
- No new dependency. Polling uses `setInterval`. 
- POC reference: the POC has no reload. `loadProcess` reads and parses the file on every use and throws on a bad file (`plugins/friday/src/spec.ts:115-118`, `:121-128`), so one bad edit stops the process with no item. Nothing is ported.

## File Changes

### New Files
- `engine/src/jobs/library.ts` — `JobLibrary`: polling, last-good per job, status for the API
- `engine/src/jobs/error-items.ts` — `JobErrorItems`: opens, updates and closes the error items
- `engine/src/jobs/live-mode-source.ts` — `LiveJobModeSource implements ModeSource`
- `engine/test/jobs-library.test.ts`, `engine/test/jobs-error-items.test.ts`, `engine/test/jobs-live-mode-source.test.ts`

### Modified Files
- `engine/src/jobs/index.ts` — re-export the three new modules

## Implementation Details

### Why polling and not `fs.watch`
The library scans the job folders every 3 seconds (`DEFAULT_POLL_MS = 3000`). Five small files take well under a millisecond each, and this meets 06 FR-7's 10 seconds with room. `fs.watch` was rejected:
- Editors save by writing a temp file and renaming, and `git checkout` replaces whole folders. Watches on a replaced folder go quiet without an error.
- The checkout path can change in Settings (06 FR-6), which would need watches torn down and rebuilt.
- A missed event is a silent failure that leaves a stale job running. A poll cannot miss a change.

### Library (`engine/src/jobs/library.ts`)

```typescript
import type { JobKey, JobProblem } from '../api/contract.js';

export const DEFAULT_POLL_MS = 3000;

export interface JobStatus {
  key: JobKey;
  job: JobFile | null;            // last good version; null when there has been none since start
  problems: readonly JobFileProblem[];   // current file's problems, sorted by line; empty when valid
  problem: JobProblem | null;     // FRI-2 shape: first problem plus using_last_good
  since: string | null;           // ISO time the current problems were first seen
}

export interface JobLibraryDeps {
  store: Store;
  settings?: () => Promise<EngineSettingsFile>;              // default loadEngineSettings
  scan?: (checkout: string) => Promise<JobFolderScan>;       // default scanJobFolders
  load?: (checkout: string, key: JobKey) => Promise<JobLoadResult>;   // default loadJob
  now?: () => Date;
  log: Logger;
  pollMs?: number;                                           // default DEFAULT_POLL_MS
}

export class JobLibrary {
  constructor(deps: JobLibraryDeps);
  start(): Promise<void>;                     // first full scan, then the poll timer
  stop(): Promise<void>;                      // clears the timer, waits for a scan in flight
  refresh(): Promise<void>;                   // one full scan now
  reload(key: JobKey): Promise<JobStatus>;    // one job now; used after a Settings write and by the mode source
  job(key: JobKey): JobFile | null;           // what the scheduler, launcher and gate use
  runnable(key: JobKey): boolean;             // job(key) !== null
  status(key: JobKey): JobStatus;
  statuses(): JobStatus[];                    // registry order
}
```

Rules:
- `start()` awaits the first `refresh()` before returning, so FRI-11 never sees a job before it has been checked. It then sets `setInterval(() => void this.refresh(), pollMs)` with `.unref()`. Calling `start()` twice throws `Error('job library already started')`.
- All scans run through one promise chain (`this.chain = this.chain.then(...)`). A poll that fires while a scan is running is skipped, not queued. `reload(key)` is queued on the same chain, so two scans never race on one job's state.
- `refresh()`: `settings()`, then `resolvedCheckout(s)`, then `scan(checkout)`. For each registry key, it calls `apply(key, result)`. Then it calls `errorItems.syncUnknown(scan.unknown)`.
- `reload(key)`: the same, with `load(checkout, key)` for one key. Unknown folders are not touched.
- A throw from `scan` or `load` for reasons other than a bad file (an `EACCES` on `jobs/`, a disk error) is turned into one problem per affected key: `{ file: 'jobs/<key>/job.md', field: null, line: null, message: 'Friday could not read the job folder: <err.message>' }`. It then goes through `apply` like any other problem, so it keeps the last good version and raises an item.
- A throw from `settings()` (an `EngineSettingsError`) skips the scan: every job keeps its current state, and the library logs at `error` with the field and message, once per distinct message. This is a deliberate quiet path, for these reasons:
  - Without settings there is no checkout path, so no job file can be read or judged.
  - Turning every job off because the settings file is broken would stop Friday over a file that is not a job file.
  - The settings error is already Mike's to see: FRI-13's `settings.get` and FRI-15's `friday status` report it.

`apply(key, result)`, the state machine. The library keeps `{ job, problems, signature, since }` per key, where `signature` is `'ok:' + sha256(job.text)` for a valid result and `'bad:' + JSON.stringify(problems)` for a bad one.

| Before | Result | Then |
|---|---|---|
| any | valid, same signature | nothing |
| any | valid, new signature | `job = result.job`, `problems = []`, `since = null`; log `info` "job reloaded" with key and file; `errorItems.resolve(key)` |
| any | bad, same signature | nothing |
| any | bad, new signature | `job` kept as it was (the last good version, or null); `problems = result.problems`; `since = now` when it was valid before, else unchanged; log `warn` with key and the first problem; `errorItems.report(key, problems, job !== null)` |

- So the scheduler keeps the previous schedule and prompt while the file is bad, and takes the new version on the first poll after a fix. "From the job's next cycle" (06 FR-7) holds because FRI-11 reads `job(key)` at each tick and FRI-10 takes its snapshot at run start.
- `problem` in `JobStatus` is `{ ...problems[0], using_last_good: job !== null }`, or null when there are no problems.
- `status(key).problems` lists every problem. FRI-2's `JobProblem` has room for one, so the API shows the first, and the item lists them all.
- On the first scan after start, `job` starts null for every key. A bad file at start therefore leaves `job` null, `runnable` false, and the item says the job will not run (06 FR-11).

### Error items (`engine/src/jobs/error-items.ts`)

```typescript
export const ERROR_ITEM_LABEL = 'Job file error';
export const UNKNOWN_FOLDER_LABEL = 'Unknown job folder';

export class JobErrorItems {
  constructor(store: Store, log: Logger);
  report(key: JobKey, problems: readonly JobFileProblem[], usingLastGood: boolean): void;
  resolve(key: JobKey): void;
  syncUnknown(unknown: readonly JobFileProblem[]): void;
}
export function describeProblems(file: string, problems: readonly JobFileProblem[], usingLastGood: boolean): string;
export function problemLine(p: JobFileProblem): string;
```

The item follows FRI-3's note exactly: `store.tasks.create({ job: key, ref: 'jobs/<key>/job.md', subject, label: ERROR_ITEM_LABEL, created_by: 'job', status: 'needs feedback', description })`. FRI-3's one-open rule on job and ref is what keeps it to one item per job file.

- `problemLine(p)`: `line <n>, <field>: <message>`, leaving out the parts that are null. Examples: `line 5, schedule: Invalid value for minute: 61`; `job.md is missing`.
- `subject` is `problemLine(problems[0])`. FRI-3 trims it to 80 characters. Example name: "Job file error jobs/reviews/job.md, line 5, schedule: Invalid value for minute: 61".
- `describeProblems` gives:

```text
jobs/reviews/job.md has 2 problems:
- line 5, schedule: Invalid value for minute: 61
- line 7, model: model must be one of opus, sonnet, haiku

Friday is still running this job with its last good version. Fix the file and Friday closes this item by itself.
```

  When `usingLastGood` is false, the last paragraph reads: "This job has no good version since the engine started, so it does not run. Fix the file and Friday closes this item by itself."
- `report(key, …)`:
  1. `open = store.tasks.openFor(key, ref)`.
  2. No open item: `create(...)`, then log `warn` with the task name.
  3. An open item whose name starts with `ERROR_ITEM_LABEL + ' '`: `appendNote(open.handle, 'Still not valid:\n' + describeProblems(...))`. The item stays one item (02 FR-9). Its name keeps the first problem it was opened with, and the notes carry the current problems.
  4. An open task on that ref that is not an error item (only possible if Mike made an `ad-hoc` task with this exact ref): throw `JobErrorItemConflictError(key, open.name)`. The library catches it, logs it at `error`, and keeps the problem in `status(key)`, so the app still shows it in Settings. This is loud in the log and in Settings; it does not touch Mike's task.
- `report` is only called when the signature changes, so an item is never re-created while the same problems stand. If Mike dismisses the item while the file is still bad, no new item appears until the problems change or the engine restarts. Dismiss means "I know".
- `resolve(key)`: if an open error item exists for the ref, `close(handle, 'done-auto', { note: 'Fixed: jobs/<key>/job.md is valid again.' })`. The item moves to "Friday Handled It" (04 FR-3). No open item: nothing.
- `syncUnknown(unknown)` reports unknown job folders (06 FR-5). Each one is an item `create({ job: 'ad-hoc', ref: p.file, subject: p.message, label: UNKNOWN_FOLDER_LABEL, created_by: 'job', status: 'needs feedback', description: p.message + '\n\nFriday ignores this folder. Remove or rename it, and Friday closes this item by itself.' })` when no open task exists for `('ad-hoc', p.file)`. Open unknown-folder items (found with `listOpen('ad-hoc')` and the label prefix) whose folder is no longer reported are closed `done-auto` with the note "The folder is gone." The folder's contents are never read.

### Mode source (`engine/src/jobs/live-mode-source.ts`)

```typescript
export class LiveJobModeSource implements ModeSource {
  constructor(library: JobLibrary);
  modeFor(job: JobKey): Promise<JobMode>;
}
```

`modeFor` calls `library.reload(job)` and returns `status.job.settings.mode`. When `status.job` is null, it throws `JobModeUnavailableError(job, problemLine(status.problems[0]))`, and the gate refuses (FRI-6 step 12). The reload makes a switch to `dry-run` apply to the very next action, as FRI-6 requires, and a broken file falls back to the last good mode instead of refusing.

### Wiring (done by FRI-11, listed so the interfaces fit)

```typescript
const jobs = new JobLibrary({ store, log: log.child('jobs') });
await jobs.start();
const gate = createActionGate({ store, gitlab, modes: new LiveJobModeSource(jobs) });
```

## Error Handling
- Bad `job.md` → the last good version stays live, one error item opens or gets a note, and the problem is in `status(key)`.
- No good version since start → `job(key)` is null, `runnable(key)` is false, and the item says the job does not run. The gate refuses actions for it.
- File fixed → the new version goes live on the next poll, and the item closes `done-auto`.
- Unreadable folder → treated as a problem on each affected job (above).
- Unreadable engine settings → the scan is skipped and logged. This is the one quiet path; its reasons are listed above.
- An open non-error task on the error item's ref → `JobErrorItemConflictError`, logged at `error`, problem kept in status.
- Store errors from `create`, `appendNote` or `close` are not caught. They reject `refresh()`, the poll logs them at `error` with the key, and the next poll tries again because the signature was not recorded. The signature is set only after `errorItems` returns.

## Unit Test Specifications

`node:test` with `node:assert/strict`, `tempRoot()`, FRI-3's `testStore()` and FRI-4's `makeCheckout()` / `REVIEWS_JOB_MD`. The library gets `settings: async () => ({ ...DEFAULT_ENGINE_SETTINGS, checkout_path: checkout })`, a fixed `now`, and a logger with a `sink`. Tests call `refresh()` directly, except the poll timing test.

### `JobLibrary` (`jobs-library.test.ts`)

| Case | Setup and action | Expected |
|---|---|---|
| Valid at start | valid reviews file; `start()` | `job('reviews')` set; `runnable` true; no open task |
| Bad edit keeps last good | valid `schedule: "0 8 * * 1-5"`; `refresh()`; rewrite with `schedule: "61 * * * *"`; `refresh()` | `job('reviews').settings.schedule` is still `0 8 * * 1-5`; `status.problem.using_last_good` true, field `schedule` |
| Fixed edit goes live | then rewrite with `schedule: "30 9 * * 1-5"`; `refresh()` | `job('reviews').settings.schedule` is `30 9 * * 1-5`; `status.problem` null |
| Bad at start | invalid file; `start()` | `job` null; `runnable` false; `using_last_good` false |
| Missing file | no `jobs/pipelines/` | `runnable('pipelines')` false; problem "job.md is missing" |
| Prompt change | change only the body | `job().template` is the new body |
| Unchanged file | `refresh()` three times with no edit | one "job reloaded" log line; no store writes after the first |
| Unreadable folder | `scan` stub throws `EACCES` | every key has the "could not read" problem; last good kept |
| Broken settings | `settings` stub throws `EngineSettingsError` | every status unchanged; one `error` log line across two refreshes |
| Single-job reload | edit `mode`; `reload('reviews')` | the new mode is live with no full scan (`scan` stub not called) |
| Polling within 10 s | `pollMs: 50`, `start()`, edit the file, wait up to 1 s | the change is live; `stop()` resolves and no timer remains |
| No settings in store | after several reloads | every table's rows hold no `schedule`, `model` or `budget_usd` value from the file (search the database file's text for the schedule string) |

### `JobErrorItems` (`jobs-error-items.test.ts`)

| Case | Expected |
|---|---|
| One item per bad file | bad file, `refresh()` twice, then a second different problem and `refresh()` | one open task, `needs feedback`, job `reviews`, ref `jobs/reviews/job.md`, name starting "Job file error jobs/reviews/job.md, line 5, schedule:"; one "Still not valid" note |
| Item names file, field and problem | description contains `jobs/reviews/job.md`, `line 5, schedule:` and croner's message |
| Item closes when fixed | fix the file, `refresh()` | the task is `done-auto` with the "Fixed" note; it is in `listHandled` and not in `listNeedsMe` |
| No good version wording | bad at start | description says the job does not run |
| Last good wording | good then bad | description says it runs on its last good version |
| Dismissed item not re-created | cancel the item; `refresh()` with the same problem | no new task; a different problem then opens a new one |
| Restart with an open item | open item in the store; new library on the same store; file still bad | no second task; one note saying the job has no good version |
| Restart after a fix | open item in the store; new library; file valid | item closed `done-auto` |
| Every problem listed | three problems | description lists three lines, sorted by line |
| Unknown folder | `jobs/quick-wins/` exists | one `ad-hoc` task named "Unknown job folder jobs/quick-wins, …"; removing the folder closes it `done-auto` |
| Ref conflict | Mike's `ad-hoc` task with ref `jobs/ad-hoc/job.md` open; break `jobs/ad-hoc/job.md` | Mike's task unchanged; `error` log; `status('ad-hoc').problem` set |

### `LiveJobModeSource` (`jobs-live-mode-source.test.ts`)

| Case | Expected |
|---|---|
| Live mode read | `mode: live` → `live` |
| Switch applies at once | change the file to `dry-run`, no `refresh()` → `modeFor` returns `dry-run` |
| Broken file keeps mode | good `live`, then a bad cron → `live` |
| No good version | bad at start → `JobModeUnavailableError` naming the problem |

### Key scenario: a bad cron edit
Setup: `jobs/reviews/job.md` valid with `schedule: "*/30 7-17 * * 1-5"`; library started.
Action: Mike changes the line to `schedule: "*/30 7-17 * * 1-8"`; one poll; then he changes it back; one poll.
Expected: during the bad edit, `job('reviews').settings.schedule` stays `*/30 7-17 * * 1-5`, and exactly one item in `listNeedsMe` names `jobs/reviews/job.md`, `schedule` and croner's day-of-week message. After the fix, that item is `done-auto` and `listNeedsMe` is empty.

## Notes
- Commit and MR title type: `feat`. Suggested title: `feat(engine): reload job folders live with last-good fallback and error items`.
- Build check: from `engine/`, `npm run check`.
- No existing reload or error-item mechanism exists in the Friday repo or the POC (see Dependencies). Error items reuse FRI-3's task rules instead of a new mechanism.
- Until FRI-19 to FRI-22 ship their job folders, a running engine shows four "job.md is missing" items. That is accurate: those jobs cannot run.
- Skills and playbooks are not validated (06 FR-9 checks `job.md` only), so they have no last-good copy. FRI-10 copies them from disk at run start. FRI-4's folder-entry check still flags a stray entry such as `hooks/` as a problem on `job.md`.

## Cross-plan notes
- FRI-3 (followed): error items use exactly the `create` call FRI-3 gives for FRI-8. Unknown-folder items (06 FR-5) are an extension: they use job `ad-hoc`, because FRI-3's `job` column needs a registry key and an unknown folder has none. Open question for Mike: is an item for an unknown folder wanted, or is a log line enough?
- FRI-4 (followed): `scanJobFolders`, `loadJob`, `JobFileProblem` and FRI-4's repo-relative `file` are used as defined. `JobFileProblem` plus `using_last_good` gives FRI-2's `JobProblem`.
- FRI-6 (honored): `LiveJobModeSource` is the last-good `ModeSource` FRI-6 asked for.
- Ask: to FRI-11: construct one `JobLibrary`, `await start()` before the first tick, read `library.job(key)` fresh at every tick (never hold a `JobFile` across ticks), skip keys where `runnable(key)` is false, and pass `new LiveJobModeSource(library)` to `createActionGate`.
- Ask: to FRI-10: build the snapshot's `job.md` from the last good `JobFile.text`, not from the file on disk, since the disk file may be the broken edit; copy `skills/` and `playbooks/` from disk.
- Ask: to FRI-12: do not dispatch a task whose job has `runnable(key)` false (this includes `ad-hoc`); leave it `new` and note why once.
- Ask: to FRI-13: build `JobView.settings`, `next_runs` and `problem` from `library.status(key)`; call `library.reload(change.job)` after `setJobField`. A job with no good version has no settings to show, so FRI-13 must pick how `jobs.list` shows it (FRI-2's `JobView.settings` is required).

## Code Comment Guidelines
Avoid comments in code. Details around why code was written or what it does belong in the git commit, not in the source files. Comments which are absolutely vital (security warnings, "do not edit" notes, a `gitleaks:allow` suppression marker on a fixture value) may be included in the source files. So-called 'step comments', i.e. '// initialize connection', '// provide user name', etc. should never be placed in source files. Never reference a spec, plan, or decision-record ID in a code comment, such as '// per AC-3' or '// see D-10'. The ID means nothing to a reader without that document open, and that context belongs in the plan or the git commit, not the source file. This rule applies equally to test names and descriptions (`it('...')`, `describe('...')`). Name the behavior under test, never the criterion or plan ID.
