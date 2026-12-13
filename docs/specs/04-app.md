# Friday Specification: Mac App

## Document Metadata
- **Version**: 0.1.0
- **Author**: Mike Andersen
- **Created**: 2026-12-13
- **Status**: Draft
- **Related Specs**: [01-overview.md](01-overview.md), [02-tasks-and-engine.md](02-tasks-and-engine.md)

## Executive Summary
The Friday app is a native Mac window that shows what Friday did and what needs Mike. Every item opens the agent's session in Terminal with one click. The app holds no business rules. It reads state from the engine and sends every action through the engine.

## User Story
As Mike, I want one window that tells me what needs me and what Friday handled, so that I can act on each item in one click.

## Functional Requirements

### Window
- **FR-1**: The app has one main window with two tabs: **Friday Needs Me** and **Friday Handled It**. The window remembers its size and position.
- **FR-2**: "Friday Needs Me" lists every task in `needs feedback`, and every agent-created task waiting for approval. The newest item is at the top.
- **FR-3**: "Friday Handled It" lists closed tasks with status `done-auto`. It shows the last 7 days by default. Mike can change the range and search by name.
- **FR-4**: Each row shows the task name, its job, its ref as a link, the time of its last change, and the first line of its notes.
- **FR-5**: Selecting a row shows the task's detail: its description, full notes, child tasks, runs with their cost, and the outward actions from 03 FR-14.

### Actions
- **FR-6**: Every task with a run has **Resume**. Resume opens a new Terminal.app window that resumes the task's last session, on the Mac or on Bartleby (03 FR-19).
- **FR-7**: An item in "Friday Needs Me" has these actions:
  - **Done**: Mike handled it. The task closes as `done`.
  - **Dismiss**: Mike does not want it. The task closes as `cancelled`.
  - **Approve**: only for an agent-created task. The task runs.
  - **Open**: opens the task's ref in the browser.
- **FR-8**: An item in "Friday Handled It" has Resume and Open.
- **FR-9**: Done, Dismiss, and Approve take effect at once with no confirmation. A failed action shows its error on the row and leaves the row in place.

### Engine status and controls
- **FR-10**: A status bar at the top of the window shows the engine state: running, paused, stopped, paused for usage until a time (02 FR-17), or not reachable.
- **FR-11**: The status bar has Pause, Resume, and Stop (02 FR-15). Stop asks for confirmation, because it ends running agents. When the engine is not reachable, the status bar offers Start Engine.

### Attention
- **FR-12**: The Dock icon shows a badge with the number of items in "Friday Needs Me". With no items, there is no badge.
- **FR-13**: When a new item enters "Friday Needs Me", the app bounces its Dock icon once and plays one sound. An item never triggers the bounce or the sound a second time. Several new items in one refresh give one bounce and one sound.
- **FR-14**: The app sends no notifications other than FR-12 and FR-13.

### Settings
- **FR-15**: A standard Settings window (Command-comma) lists each job with its enabled state, mode (`dry-run` or `live`), schedule, working hours, model, and budget per run. Mike can edit each one. Changes go to the engine and take effect on the next cycle.
- **FR-16**: Settings also holds the run limits for the Mac and for Bartleby (02 FR-18).

### Loading, error, and empty states
- **FR-17**: While the first load is pending, each tab shows a progress indicator.
- **FR-18**: If the engine is not reachable, each tab shows "Friday's engine is not running" with Start Engine. It never shows an empty list in this case.
- **FR-19**: If a load fails for another reason, the tab shows the error and a Retry button. It never shows an empty list in this case.
- **FR-20**: When a load succeeds with no items, "Friday Needs Me" shows "Nothing needs you right now." and "Friday Handled It" shows "Friday has not finished any task in this period."

### Build and install
- **FR-21**: One command builds the app with Swift Package Manager, makes `Friday.app`, signs it ad hoc, and installs it in `~/Applications`. It needs no Xcode project and no admin rights.

## Non-Functional Requirements
- The app reflects an engine change within 5 seconds.
- The app uses standard macOS controls, so that keyboard navigation and VoiceOver work.

## Explicit Constraints (DO NOT)
- **DO-NOT-1**: Do NOT add a menu bar item — Mike chose the window and the Dock badge only.
- **DO-NOT-2**: Do NOT put task rules in the app — the engine decides statuses and transitions.

## Acceptance Criteria
1. **AC-1 — Two tabs list the right tasks**: "Friday Needs Me" shows exactly the tasks in FR-2, and "Friday Handled It" shows exactly the `done-auto` tasks in the range. **Owner:** MAPS
2. **AC-2 — Resume opens the session**: Resume on a Mac task and on a Bartleby task opens Terminal in the right session. **Owner:** User
3. **AC-3 — Done, Dismiss, Approve**: Each action changes the task status as FR-7 states, and the row moves or leaves within 5 seconds. **Owner:** MAPS
4. **AC-4 — Badge, bounce, and sound once**: The badge matches the item count, and each new item gives one bounce and one sound, never two. **Owner:** User
5. **AC-5 — Engine controls**: Pause, Resume, Stop, and Start Engine work from the status bar. **Owner:** MAPS
6. **AC-6 — States are distinct**: Loading, engine not reachable, load failure, and empty each show their own message. **Owner:** MAPS
7. **AC-7 — Settings apply**: A schedule changed in Settings takes effect on the next cycle. **Owner:** MAPS
8. **AC-8 — Builds without Xcode or admin**: The build command produces a working, signed `Friday.app` on Mike's Mac. **Owner:** User

## Acceptance Tests
1. **AT-1 — Tab contents** — **Verifies**: AC-1 — **Method**: automated test of the view model with a seeded engine — **Expected**: the lists match.
2. **AT-2 — Resume** — **Verifies**: AC-2 — **Method**: manual UI interaction — **Expected**: Terminal opens the expected session in both cases.
3. **AT-3 — Item actions** — **Verifies**: AC-3 — **Method**: automated test of the view model — **Expected**: the statuses change and the lists update.
4. **AT-4 — Attention** — **Verifies**: AC-4 — **Method**: manual UI interaction with seeded items — **Expected**: one bounce and one sound per new item.
5. **AT-5 — Engine controls** — **Verifies**: AC-5 — **Method**: automated test with a fake engine — **Expected**: each control sends the right request.
6. **AT-6 — Distinct states** — **Verifies**: AC-6 — **Method**: automated test of the view model for each state — **Expected**: the four messages.
7. **AT-7 — Settings** — **Verifies**: AC-7 — **Method**: automated test — **Expected**: the engine uses the new schedule.
8. **AT-8 — Build** — **Verifies**: AC-8 — **Method**: manual — **Expected**: the app launches and shows the tabs.

## Open Questions
None.

## Version History

| Version | Date | Author | Changes |
|---------|------|--------|---------|
| 0.1.0 | 2026-12-13 | Mike Andersen | Initial draft |
