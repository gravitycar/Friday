# Implementation Plan: FRI-24b — Main window: detail, item actions and Resume

## Executive Summary
This plan fills in the right side of Friday's main window and adds the item buttons. Selecting an item shows its description, full notes, child tasks, runs with their cost, and the outward actions Friday took or refused on it. Each item gets the buttons the engine says it has: Done, Dismiss, Approve, Open and Resume. Done, Dismiss and Approve act at once; if one fails, the error shows on the row and the row stays. Resume asks the engine for the command that reopens the agent's session and runs it in a new Terminal window, on the Mac or on Bartleby.

## Spec Context
04 FR-5 defines the detail pane, 04 FR-6 to FR-9 the item actions and Resume, and 03 FR-14 and FR-19 what the detail and a Bartleby Resume must show and do. The engine decides every affordance (`TaskRow.actions`) and builds the Resume command (FRI-13); this item only displays, calls and opens.

Catalog item: FRI-24b — Main window: detail, item actions and Resume
Specification section: 04 FR-5 to FR-9, 04 NFR; 02 FR-3, FR-6, FR-23; 03 FR-14, FR-19
Acceptance criteria addressed: 04 AC-3 — Done, Dismiss, Approve (automated, 04 AT-3); 04 AC-2 — Resume opens the session (the app side here; the manual 04 AT-2 run is FRI-29's)

Constraints observed:
- 04 DO-NOT-2 (no task rules in the app): buttons come only from `row.actions`, in the order the engine sends. The app never decides that a task can be approved, done or resumed, never builds a Resume command, and never moves a row itself: after an action it asks for a refresh and shows what the engine returns. Detail lists (children, runs, actions) show in the engine's order.
- 01 DO-NOT-1 to DO-NOT-3: Approve calls `tasks.approve`, which approves a Friday task, not an MR. No GitLab call exists in the app.
- 01 DO-NOT-4, DO-NOT-5: Resume opens Mike's own interactive session in Terminal; the app starts no agent run and holds no credential.
- 01 DO-NOT-6: no secret anywhere; fixtures are FRI-2's placeholder data.
- 01 DO-NOT-7, 04 DO-NOT-1, 04 FR-14: no menu bar item and no notification. FRI-23's source guard still runs.
- 01 DO-NOT-8: nothing is installed; Terminal is driven per click.
- 02 FR-3: all new text is built in display types that the names-only checks cover. The Resume command (whose folder may contain a handle) is never shown in the app.

## Dependencies
- Blocked by: FRI-24a. Uses `MainWindowModel` (`needsMe`, `handled`, `refresh`, `needsMeSelection`, `handledSelection`, `selectedTab`, `content(for:)`), `MainTab`, `TabContent`, `TaskRowDisplay`, `TaskListTab`, `TaskRowView`, `TabStateView`, `DetailPlaceholder` (deleted here), `NamesOnlyTests`.
- Uses FRI-23: `EngineClient`, `Api.tasksGet`, `tasksDone`, `tasksDismiss`, `tasksApprove`, `tasksResumeCommand`, `TaskDetail`, `TaskRow`, `TaskLink`, `RunSummary`, `ActionRecord` (with `detail`), `ResumeCommand`, `ItemAction`, `Loadable.capture`, `RefreshLoop.refreshNow`, `ContractCoding`, `FakeEngineServer`, `ContractFixtures`; the plist's `NSAppleEventsUsageDescription`.
- Uses FRI-2 fixtures: `tasks.get/parent-with-children.json`, `tasks.get/bartleby-child.json`, `tasks.get/not-found.json`, `tasks.done/ok.json`, `tasks.done/closed-task.json`, `tasks.dismiss/ok.json`, `tasks.approve/ok.json`, `tasks.approve/job-task.json`, `tasks.resumeCommand/mac.json`, `tasks.resumeCommand/bartleby.json`, `tasks.resumeCommand/no-run.json`.
- Blocks: FRI-29 (04 AT-2 runbook).
- POC reference: `plugins/friday/src/inbox.ts:165-176` (`resume`) escapes the command for AppleScript (`\` then `"`) and runs `osascript -e 'tell application "Terminal" to do script "…"' -e '… to activate'`. That escaping and the two `osascript` statements are ported into `TerminalLauncher`. Command building (`inbox.ts:162,170,173`) is not ported; FRI-13 owns it.

## File Changes

### New Files (`app/Sources/FridayKit/Detail/`)
- `DetailText.swift` — every user-facing string of this item.
- `TaskDetailDisplay.swift` — display text of a `TaskDetail` (with `RunDisplay`, `OutwardActionDisplay`, `TaskLinkDisplay`).
- `TaskDetailFeed.swift` — loads `tasks.get` for one selected handle.
- `DetailContent.swift` — maps the feed's state to what the pane shows.
- `ItemActions.swift` — performs Done, Dismiss, Approve, Open and Resume; keeps per-row errors.
- `TerminalLauncher.swift` — `TerminalOpening`, `TerminalLauncher`, `appleScriptLiteral`.
- `OpenTarget.swift` — `URLOpening`, `WorkspaceOpener`, `OpenTarget`.

### New Files (other)
- `app/Sources/Friday/TaskDetailView.swift`, `ItemActionBar.swift`.
- `app/Tests/FridayKitTests/TaskDetailDisplayTests.swift`, `TaskDetailFeedTests.swift`, `ItemActionsTests.swift`, `TerminalLauncherTests.swift`, `OpenTargetTests.swift`.

### Modified Files
- `app/Sources/FridayKit/MainWindow/MainWindowModel.swift` — adds `needsMeDetail`, `handledDetail`, `actions`; registers the detail refreshers; prunes action errors.
- `app/Sources/Friday/TaskListTab.swift` — `TaskDetailView` in place of `DetailPlaceholder`; per-row action bar and error; row context menu.
- `app/Sources/Friday/TaskRowView.swift` — takes an optional error line and an action bar.
- `app/Sources/Friday/DetailPlaceholder.swift` — deleted.
- `app/Tests/FridayKitTests/NamesOnlyTests.swift` — covers detail and action strings.
- `app/Tests/FridayKitTests/MainWindowModelTests.swift` — detail registration and error pruning.

## Implementation Details

### Text (`DetailText.swift`)

```swift
public enum DetailText {
    public static let selectPrompt = "Select an item to see its details."
    public static let loadFailedHeading = "Friday could not load this item."
    public static let description = "Description", notes = "Notes", children = "Child tasks", parent = "Parent task"
    public static let runs = "Runs", outwardActions = "Outward actions", totalCost = "Total cost"
    public static let noDescription = "No description.", noNotes = "No notes yet."
    public static let noRuns = "No runs yet.", noActions = "No outward actions."
    public static let runRunning = "Running", costUnknown = "Cost not recorded"
    public static let uncommittedJob = "with uncommitted job changes"
    public static let engineNotRunningAction = "Friday's engine is not running. Try again when it is."
    public static func label(_ a: ItemAction) -> String   // "Done", "Dismiss", "Approve", "Open", "Resume"
    public static func result(_ r: ActionResult) -> String // "Done", "Would do (dry run)", "Refused"
    public static func host(_ h: Host) -> String           // "Mac", "Bartleby"
    public static func status(_ s: TaskStatus) -> String   // the raw value, e.g. "needs feedback"
}
```

### Detail display (`TaskDetailDisplay.swift`)

```swift
public struct TaskLinkDisplay: Equatable, Sendable { public let name: String; public let status: String }
public struct RunDisplay: Equatable, Sendable {
    public let host: String, started: String, ended: String, cost: String, outcome: String?, jobVersion: String?
}
public struct OutwardActionDisplay: Equatable, Sendable {
    public let at: String, action: String, target: String, result: String, reason: String?, detail: String?
}
public struct TaskDetailDisplay: Equatable, Sendable {
    public let row: TaskRowDisplay
    public let status: String
    public let description: String
    public let notes: String
    public let totalCost: String
    public let parent: TaskLinkDisplay?
    public let children: [TaskLinkDisplay]
    public let runs: [RunDisplay]
    public let outwardActions: [OutwardActionDisplay]
    public var visibleStrings: [String]
    public init(_ d: TaskDetail, timeZone: TimeZone = .current, locale: Locale = .current)
}
```
- `row` is FRI-24a's `TaskRowDisplay(d.task, timeZone:locale:)`, so the header follows the same link rule.
- `description` and `notes` are copied as sent; empty becomes `noDescription` / `noNotes`. Notes are full (04 FR-5).
- Times use FRI-24a's format (`.abbreviated` date, `.shortened` time, given zone and locale).
- Money: `cost.formatted(.currency(code: "USD").locale(locale))`. `RunDisplay.cost` is `costUnknown` when `costUsd` is nil; `ended` is `runRunning` when `endedAt` is nil.
- `outcome` is copied as sent (FRI-13 writes the text).
- `jobVersion`: `jobCommit` cut to 8 characters, plus `" " + uncommittedJob` when `jobFolderDirty == true`; nil when `jobCommit` is nil (06 AC-7 recorded version).
- `OutwardActionDisplay.action` is the `OutwardAction` raw value; `target`, `reason`, `detail` are copied (FRI-6 asked that `detail` be shown).
- Lists keep the engine's order (oldest first). `visibleStrings` lists every string above, including `row.visibleStrings`.

### Detail feed (`TaskDetailFeed.swift`)

```swift
@MainActor @Observable
public final class TaskDetailFeed {
    public typealias Fetch = @Sendable (TaskHandle) async throws -> TaskDetail
    public private(set) var handle: TaskHandle?
    public private(set) var state: Loadable<TaskDetail> = .loading
    public init(fetch: @escaping Fetch)
    public convenience init(client: EngineClient)   // client.call(Api.tasksGet, TaskRef(task: $0))
    public func show(_ handle: TaskHandle?) async
    public func refresh() async
}
```
- `show(h)`: if `h == handle`, do nothing. Otherwise set `handle = h`, `generation += 1`, `state = .loading`, then `await refresh()`. With `h == nil` it only clears (no fetch).
- `refresh()`: returns at once when `handle` is nil (per-item data is fetched only for the selected item). Otherwise the same generation rule as FRI-24a's `HandledFeed`: capture `gen` and `h`, `await Loadable.capture { try await fetch(h) }`, drop the result if `gen != generation`, and do not let a `.loading` (cancellation) result replace a loaded value.

Silent drop of a stale result, for these reasons:
- It is the detail of an item Mike has moved away from, so showing it would show the wrong task.
- The fetch for the new selection is already running and will show its own result or error.

### Detail content (`DetailContent.swift`)

```swift
public enum DetailContent: Equatable, Sendable {
    case nothingSelected, progress, engineNotRunning
    case failure(message: String)
    case detail(TaskDetailDisplay)
    public static func make(handle: TaskHandle?, state: Loadable<TaskDetail>) -> DetailContent
}
```
`handle == nil` → `.nothingSelected`; `.loading` → `.progress`; `.unreachable` → `.engineNotRunning`; `.failed(m)` → `.failure(m)` (a `not_found` message shows as the engine wrote it); `.loaded(d)` → `.detail(TaskDetailDisplay(d))`.

### Item actions (`ItemActions.swift`)

```swift
@MainActor @Observable
public final class ItemActions {
    public typealias Change = @Sendable (ItemAction, TaskHandle) async throws -> Void
    public typealias ResumeFetch = @Sendable (TaskHandle) async throws -> ResumeCommand
    public private(set) var errors: [TaskHandle: String] = [:]
    public private(set) var busy: Set<TaskHandle> = []
    public init(change: @escaping Change, resume: @escaping ResumeFetch, refresh: RefreshLoop,
                terminal: any TerminalOpening, opener: any URLOpening)
    public convenience init(client: EngineClient, refresh: RefreshLoop)   // TerminalLauncher(), WorkspaceOpener()
    public func buttons(for row: TaskRow) -> [ItemAction]                 // row.actions, unchanged
    public func perform(_ action: ItemAction, on row: TaskRow) async
    public func error(for handle: TaskHandle) -> String?
    public func prune(keeping handles: Set<TaskHandle>)
}
```
The convenience `change` maps `.done`, `.dismiss`, `.approve` to `Api.tasksDone`, `tasksDismiss`, `tasksApprove` with `TaskRef`; any other action passed to it traps with `preconditionFailure("not an engine change: <action>")`, because `perform` never sends one (a programming error must be loud).

`perform(action, row)`:
1. If `!row.actions.contains(action)` → `preconditionFailure`. The view only draws offered buttons, so this is a bug, not a user state.
2. If `busy.contains(row.handle)` → return (a second click while the first is in flight). Otherwise insert into `busy`, remove `errors[row.handle]`, and remove from `busy` with `defer`.
3. By action:
   - `.done`, `.dismiss`, `.approve`: `r = await Loadable.capture { try await change(action, row.handle) }`. On `.loaded`: `refresh.refreshNow()` (FRI-23's ask), so the row moves or leaves within one read (04 AC-3). On `.unreachable`: `errors[h] = DetailText.engineNotRunningAction`. On `.failed(m)`: `errors[h] = m` (the engine's text, FRI-13's ask). The row stays: nothing is removed locally (04 FR-9). On `.loading` (cancelled): nothing.
   - `.open`: `OpenTarget(row.refUrl)`; nil → `errors[h] = "Friday cannot open this item's link."` Otherwise `opener.open(target)`; a thrown `OpenError` sets `errors[h]` to its `message`.
   - `.resume`: `r = await Loadable.capture { try await resume(row.handle) }`; failures as above. On `.loaded(cmd)`: `try await terminal.open(cmd.command)`; a thrown `TerminalError` sets `errors[h] = error.message`. No refresh.
- No action is retried automatically (a retried Done could close twice; FRI-23 rule).
- `prune(keeping:)` drops errors and busy marks for handles not in the set. A row that left both lists has no row to show its error on.

### Terminal (`TerminalLauncher.swift`)

```swift
public protocol TerminalOpening: Sendable { func open(_ command: String) async throws }
public struct TerminalError: Error, Equatable, Sendable { public let message: String }
public func appleScriptLiteral(_ s: String) -> String   // "\"" + s with \ → \\ then " → \" + "\""
public struct TerminalLauncher: TerminalOpening {
    public typealias Runner = @Sendable (_ executable: URL, _ arguments: [String]) async throws -> (status: Int32, stderr: String)
    public init(runner: @escaping Runner = TerminalLauncher.runProcess)
    public func open(_ command: String) async throws
    public static func arguments(for command: String) throws -> [String]
    public static let runProcess: Runner
}
```
- `arguments(for:)` throws `TerminalError("The engine's resume command is not a single line.")` when the command is empty or contains `\n`, `\r` or NUL (Terminal's `do script` would run each line). Otherwise returns `["-e", "tell application \"Terminal\" to do script \(appleScriptLiteral(command))", "-e", "tell application \"Terminal\" to activate"]`. `do script` with no target opens a new window (04 FR-6).
- `open` runs `/usr/bin/osascript` with those arguments through `runner`. No shell is involved; the command text reaches only Terminal's shell, exactly as the engine built it.
- `runProcess`: a `Process` with stdin `/dev/null`, stdout discarded, stderr captured; awaited through `terminationHandler` in a checked continuation. A launch failure throws `TerminalError("Friday could not start osascript: <description>")`.
- Non-zero status → `TerminalError("Terminal did not open: <stderr trimmed>")`. If stderr contains `-1743` (automation not allowed), the message is instead "Friday is not allowed to control Terminal. Allow it in System Settings, Privacy & Security, Automation." The macOS prompt uses FRI-23's `NSAppleEventsUsageDescription`, and FRI-23's stable signing requirement keeps the grant across rebuilds.
- `osascript` is used rather than `NSAppleScript` so the call never blocks the main thread; the Apple event is still attributed to Friday.app (its child process), so the grant is Friday's.

### Open (`OpenTarget.swift`)

```swift
public enum OpenTarget: Equatable, Sendable {
    case web(URL)
    case file(URL)
    public init?(_ refUrl: String?)
}
public protocol URLOpening: Sendable { @MainActor func open(_ target: OpenTarget) throws }
public struct OpenError: Error, Equatable, Sendable { public let message: String }
public struct WorkspaceOpener: URLOpening { public init() }
```
- `init?`: nil for nil or unparsable; `https` with a host → `.web`; `file` with an absolute path → `.file`; any other scheme → nil.
- `WorkspaceOpener.open`: `.web` → `NSWorkspace.shared.open(url)`, throwing `OpenError(message: "macOS could not open the link.")` when it returns false; `.file` → `NSWorkspace.shared.activateFileViewerSelecting([url])`, which reveals FRI-8's job file in Finder and never launches it.

### Window model changes (`MainWindowModel.swift`)

```swift
public let needsMeDetail: TaskDetailFeed
public let handledDetail: TaskDetailFeed
public let actions: ItemActions
public init(needsMe:handled:refresh:needsMeDetail:handledDetail:actions:)
public func detail(for tab: MainTab) -> TaskDetailFeed
public func detailContent(for tab: MainTab) -> DetailContent
public func rows(for tab: MainTab) -> [TaskRow]   // the loaded rows of that tab, or []
```
- The convenience `init(client:refresh:)` builds both detail feeds and `ItemActions(client:refresh:)`.
- `init` adds two more refreshers: `{ await needsMeDetail.refresh() }` and `{ await handledDetail.refresh() }`. The selected item's detail therefore updates on every tick (04 NFR 5 seconds); with nothing selected they make no call.
- After each list refresh, besides FRI-24a's `pruneSelection()`, it calls `actions.prune(keeping:)` with the union of handles in both tabs' loaded rows, only when both tabs are `.loaded` (the same "keep while not loaded" rule as the selection).

### Views (`app/Sources/Friday/`)

`ItemActionBar(row:actions:)`: `HStack` of `Button(DetailText.label(a)) { Task { await actions.perform(a, on: row) } }` for each `a` in `actions.buttons(for: row)`, `.buttonStyle(.borderless)`, `.controlSize(.small)`, disabled while `actions.busy.contains(row.handle)`, each with `.accessibilityLabel("\(label), \(row.name)")`. No confirmation dialog (04 FR-9).

`TaskRowView(display:error:bar:)`: FRI-24a's three lines, with the action bar trailing on line 1. When `error` is set, a fourth line: `Label(error, systemImage: "exclamationmark.triangle")`, `.foregroundStyle(.red)`, `.textSelection(.enabled)`, and it joins the row's combined accessibility label.

`TaskListTab`: the right side of the `HSplitView` becomes `TaskDetailView(model:tab:)`. Rows pass `error: model.actions.error(for: row.handle)` and an `ItemActionBar`. Each row also gets `.contextMenu` with the same buttons, so keyboard and VoiceOver users reach them from the selected row (04 NFR).

`TaskDetailView(model:tab:)`:
- `.task(id: selection) { await model.detail(for: tab).show(selection) }`, where `selection` is the tab's selection binding value.
- `switch model.detailContent(for: tab)`:
  - `.nothingSelected` → `Text(DetailText.selectPrompt).foregroundStyle(.secondary)`.
  - `.progress` → `ProgressView()`.
  - `.engineNotRunning` → `Text(MainWindowText.engineNotRunning)`.
  - `.failure(m)` → `Text(DetailText.loadFailedHeading)`, `Text(m).textSelection(.enabled)`, `Button(MainWindowText.retry) { model.retry() }`.
  - `.detail(d)` → a `ScrollView` of a `Form`-like `VStack(alignment: .leading)`: header (name, status, job, ref link, updated), the `ItemActionBar` for the loaded `TaskDetail.task` row and its error line (the detail's `task` row is the engine's current row, so its actions are current), then sections in this order: Description, Notes (`Text(d.notes).textSelection(.enabled)`), Parent task (when present), Child tasks (name and status per line), Runs (a `Grid`: host, started, ended, cost, outcome, job version) with Total cost under it, Outward actions (a `Grid`: time, action, target, result, then reason and detail lines when present). Empty lists show their `no…` text.
- Parent and child names are plain text: they may not be in either list, and the app does not navigate to tasks outside the lists.

## Error Handling
- Done, Dismiss or Approve refused (`not_allowed`, `not_found`) or failed → the engine's message on that row (and in the detail header); the row stays until a refresh says otherwise.
- Engine unreachable during an action → "Friday's engine is not running. Try again when it is." on the row; the tabs show their own unreachable state on the next tick.
- Resume refused (no session, folder removed) → the engine's message on the row; Terminal is not touched.
- Resume command with a line break → `TerminalError`, shown on the row; never sent to Terminal.
- `osascript` fails or automation is denied → the message on the row, with the Settings hint for `-1743`.
- `ref_url` missing, unparsable or not `https`/`file` → "Friday cannot open this item's link." on the row.
- Detail load fails → the pane shows the error and Retry; unreachable → the engine message.
- A stale detail result → dropped (reasons above).
- An action not in `row.actions`, or a non-change action given to `change` → trap (programming error).

## Unit Test Specifications
Swift Testing through `app/scripts/check.sh`, `@MainActor` where feeds or `ItemActions` are touched. Engine calls go through a real `EngineClient` on `FakeEngineServer` (fixture replay, or a scripted `reply` closure for stateful cases). `RefreshLoop` uses FRI-23's test-controlled sleeper. Terminal and opener are fakes that record calls.

### `TaskDetailDisplay`
| Case | Input | Expected |
|---|---|---|
| Parent with children | `tasks.get/parent-with-children.json`, `en_US_POSIX`, UTC | two children with names and statuses in fixture order; two outward actions with `reply_to_thread` "Done" and `award_emoji` "Would do (dry run)"; `detail` shown where set |
| Bartleby child | `tasks.get/bartleby-child.json` | run host "Bartleby"; `jobVersion` is the 8-character commit with no dirty text; parent present |
| Cost | run cost 0.84, total 0.84 | "$0.84" in both places |
| Unknown cost and open run | `costUsd` nil, `endedAt` nil | "Cost not recorded", "Running" |
| Dirty job folder | `jobFolderDirty` true | `jobVersion` ends with "with uncommitted job changes" |
| Empty texts | description and notes "" | "No description.", "No notes yet." |
| Full notes | multi-line notes | `notes` equals the input exactly |

### `TaskDetailFeed` and `DetailContent`
| Case | Expected |
|---|---|
| Nothing selected | `show(nil)` → no request; `.nothingSelected` |
| Select loads | `show(pl4 handle)` → request `tasks.get` `{"task":…}`; `.progress` then `.detail` |
| Not found | handle from `tasks.get/not-found.json` → `.failure` with the fixture's message |
| Unreachable | no server → `.engineNotRunning` |
| Refresh with no selection | `refresh()` makes no request |
| Stale result dropped | fetch A held, `show(B)`, release A then B → final state is B |
| Same handle | `show(h)` twice → one request |
| Tick updates detail | selected, scripted server changes notes, one `RefreshLoop` tick → new notes shown |

### `ItemActions` (04 AT-3)
| Case | Setup | Expected |
|---|---|---|
| Done moves the row | scripted server: `tasks.needsMe` lists three rows until `tasks.done` is called, then two | after `perform(.done, row)` and the triggered tick, `needsMe` rows no longer include it; request params `{"task":…}`; status in the server's answer is `done` |
| Dismiss | `tasks.dismiss/ok.json` | request sent; `refreshNow` caused one extra tick; no error |
| Approve | `tasks.approve/ok.json` on the awaiting row | request sent; refresh triggered |
| Refused | `tasks.done/closed-task.json` | `error(for:)` equals the fixture message; no refresh; row still listed |
| Approve a job task | `tasks.approve/job-task.json` | error set to the fixture message |
| Unreachable | no server | error "Friday's engine is not running. Try again when it is." |
| Error cleared on retry | refused, then a success | error nil after the second call |
| Double click | two `perform` calls together, server holds the first | one request |
| Buttons as given | row with actions `[resume, open]` | `buttons(for:)` is `[resume, open]` |
| Not offered | `perform(.approve, row)` without approve | trap (tested with `#expect(processExitsWith: .failure)`) |
| Resume on the Mac | `tasks.resumeCommand/mac.json` | terminal fake got the fixture `command` exactly; no refresh |
| Resume on Bartleby | `tasks.resumeCommand/bartleby.json` | terminal fake got the `ssh -t …` command exactly |
| No session | `tasks.resumeCommand/no-run.json` | error is the fixture message; terminal not called |
| Terminal fails | fake throws `TerminalError("x")` | error "x" |
| Open web | `ref_url` https | opener got `.web(url)` |
| Open file | `ref_url` `file:///Users/mike/projects/Friday/jobs/reviews/job.md` | opener got `.file(url)` |
| Open bad link | `ref_url` nil on a row that offers open | error "Friday cannot open this item's link." |
| Prune | errors for A and B, `prune(keeping: [A])` | only A's error left |

### `TerminalLauncher`
| Case | Input | Expected |
|---|---|---|
| Arguments | `cd '/a b' && claude --resume 'x'` | `-e`, `tell application "Terminal" to do script "cd '/a b' && claude --resume 'x'"`, `-e`, `tell application "Terminal" to activate` |
| Quotes and backslashes | `echo "a\b"` | literal `"echo \"a\\b\""` |
| Bartleby fixture | the fixture command | the literal, unescaped back, equals the command |
| Line break | `"a\nb"` | throws, runner not called |
| Empty | `""` | throws |
| Runs osascript | fake runner | executable `/usr/bin/osascript` |
| Failure | runner returns 1, stderr `execution error: x (-1600)` | `TerminalError` "Terminal did not open: execution error: x (-1600)" |
| Not allowed | stderr containing `(-1743)` | the Automation settings message |

### `OpenTarget`
| Case | Expected |
|---|---|
| https | `.web` |
| file absolute | `.file` |
| `http://…`, `javascript:x`, `file:relative`, nil | nil |

### `MainWindowModel` additions
| Case | Expected |
|---|---|
| Detail registered | one tick with a selection fetches `tasks.get` once per selected tab |
| No selection, no call | one tick with no selections makes no `tasks.get` call |
| Errors pruned | error on a handle that left both loaded lists → removed after the tick |
| Errors kept while unreachable | → unchanged |

### Names only (`NamesOnlyTests.swift` additions) (02 AT-9, app part)
| Case | Expected |
|---|---|
| Detail text holds no handle | for every `tasks.get` fixture, no `TaskDetailDisplay.visibleStrings` entry contains any handle or `tk_` |
| Fixed strings hold no number | each `DetailText` constant and every `label`, `result`, `host` value has no digit |
| Error text holds no handle | every `ok: false` fixture of `tasks.done`, `tasks.approve`, `tasks.resumeCommand`, `tasks.get` gives an `ItemActions` / `DetailContent` message with no `tk_` |
| Resume command never rendered | no file under `app/Sources/Friday/` contains `.command` inside `Text(` or `Label(` |

### Key scenario: Mike marks an escalated item Done
Setup: scripted fake engine with three Needs Me rows; window model loaded; `RefreshLoop` started with the controlled sleeper.
Action: `await model.actions.perform(.done, on: rows[0])`.
Expected: the server records `tasks.done` with that row's handle, then a `tasks.needsMe` call before any sleeper release (the `refreshNow` tick). `model.content(for: .needsMe)` shows two rows; no error is set; the detail pane, if that row was selected, clears through FRI-24a's `pruneSelection`.

## Notes
- Commit/MR title: `feat(app): add the item detail pane, item actions and Resume`.
- Build check: `app/scripts/check.sh`, then `app/scripts/install-app.sh --no-install`.
- State handling reuses FRI-23's `Loadable` and `RefreshLoop` and FRI-24a's generation rule. No new loading or error mechanism is added; `DetailContent` only maps those states.
- Resume button presence follows FRI-13: it appears only when a run has a session id (FRI-13's deviation from 04 FR-6, followed here).
- First Resume triggers macOS's Automation prompt for Terminal once; FRI-29's runbook covers it.
- No secret is involved.

## Cross-plan notes
- FRI-24a (followed): `DetailPlaceholder` is replaced by `TaskDetailView`, bound to `needsMeSelection` / `handledSelection`. Row actions and the per-row error live in `TaskRowView`. `refreshNow()` runs after Done, Dismiss and Approve. New row text is built through `TaskRowDisplay` and the new display types, which the names-only checks cover.
- FRI-24a (extended): the Open button accepts `file://` refs (revealed in Finder, never launched), because FRI-13 sends `file://` URLs for job-file error items. The row's inline link keeps FRI-24a's https-only rule.
- FRI-23 (followed): `refreshNow()` after the three changes; the plist's `NSAppleEventsUsageDescription` and stable signing identity serve the Terminal grant.
- FRI-13 (followed): the Resume `command` goes to Terminal exactly as given; `ApiError.message` shows on the row as given; `ActionRecord.detail` is shown; Resume only when offered.
- FRI-6 (followed): the action record's `detail` field is shown in the detail pane.
- FRI-14 note to all (read only its own task) does not apply to the app; the app reads any task through `tasks.get`.
- Ask: to FRI-29: in the manual app runbook (04 AT-2), click Resume on a Mac task and on a Bartleby task, accept the Automation prompt once, and confirm each Terminal window lands in the right folder and session. Rebuild with `install-app.sh` and confirm Resume works without a second prompt.

## Code Comment Guidelines
Avoid comments in code. Details around why code was written or what it does belong in the git commit, not in the source files. Comments which are absolutely vital (security warnings, "do not edit" notes, a `gitleaks:allow` suppression marker on a fixture value) may be included in the source files. So-called 'step comments', i.e. '// initialize connection', '// provide user name', etc. should never be placed in source files. Never reference a spec, plan, or decision-record ID in a code comment, such as '// per AC-3' or '// see D-10'. The ID means nothing to a reader without that document open, and that context belongs in the plan or the git commit, not the source file. This rule applies equally to test names and descriptions (`@Test("...")`, `@Suite("...")`). Name the behavior under test, never the criterion or plan ID.
