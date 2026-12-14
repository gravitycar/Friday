# Implementation Plan: FRI-24a — Main window: task lists and states

## Executive Summary
This plan replaces the app's placeholder window with Friday's main window. The window has two tabs. "Friday Needs Me" lists what is waiting on Mike, and "Friday Handled It" lists what Friday finished, with a date range and a name search. Each tab shows its own message while it loads, when the engine is not running, when a load fails, and when there is nothing to show. The window comes back at the same size and place after a relaunch. A set of checks makes sure the app never shows a task's internal number. The detail pane, the item buttons, the status bar and the Dock badge come in FRI-24b and FRI-25.

## Spec Context
04 FR-1 to FR-4 define the window, the two lists and the row contents. 04 FR-17 to FR-20 define the four list states. 02 AC-9 says no app text shows a task's numeric id, and 02 AT-9 checks it by inspecting app strings. This item builds the lists on FRI-23's `EngineClient`, `Loadable` and `RefreshLoop`. It leaves a detail slot for FRI-24b and a status bar slot and a Start Engine hook for FRI-25.

Catalog item: FRI-24a — Main window: task lists and states
Specification section: 04 FR-1 to FR-4, FR-17 to FR-20, 04 Non-Functional Requirements; 02 FR-3, AC-9, AT-9
Acceptance criteria addressed: 04 AC-1 — Two tabs list the right tasks; 04 AC-6 — States are distinct; 02 AC-9 — Names only (app part)

Constraints observed:
- 04 DO-NOT-2 (no task rules in the app): the lists show `tasks.needsMe` and `tasks.handled` results exactly as sent, in the engine's order, with no filtering, sorting or status logic. The default 7-day range comes from the engine: the app sends no `from` or `to` until Mike picks a custom range. Search is matched by the engine. The app only trims whitespace and caps the length at the schema's 200 characters.
- 01 DO-NOT-7, 04 DO-NOT-1: still one `Window` scene, with no menu bar item. FRI-23's source guard keeps running.
- 01 DO-NOT-1 to DO-NOT-6, DO-NOT-8: this item adds only read calls (`tasks.needsMe`, `tasks.handled`). It holds no credential, starts nothing, and writes only the window frame to the app's own `UserDefaults`.
- 01 Guiding Principle 5 and 02 FR-3: rows show `name`. `TaskHandle` is used only as a list identity and is never turned into text.

## Dependencies
- Blocked by: FRI-23. Uses `EngineClient`, `Api.tasksNeedsMe`, `Api.tasksHandled`, `TaskRow`, `TaskList`, `HandledList`, `HandledQuery`, `Timestamp` (`init(date:)`, `.date`), `TaskHandle`, `Loadable` (`capture`), `RefreshLoop` (`add`, `refreshNow`), `EngineFeed`, and the test support `FakeEngineServer.fixtureReplay`, `ContractFixtures`, `RepoPaths`.
- Uses the FRI-2 fixtures `tasks.needsMe/three-items.json`, `tasks.needsMe/empty.json`, `tasks.handled/default-range.json` (params `{}`), and `tasks.handled/search.json` (params `{"search":"ion"}`). FRI-13 owns the engine rules behind them.
- Blocks: FRI-24b (detail and row actions), FRI-25 (status bar, Start Engine, badge and bounce).
- POC reference: none. The POC's SwiftBar list (`inbox/friday.1m.sh`) is not ported (codebase summary sections 4 and 12).

## File Changes

### New Files (`app/Sources/FridayKit/MainWindow/`)
- `MainTab.swift` — `MainTab` enum.
- `MainWindowText.swift` — every user-facing string of this item.
- `TabContent.swift` — maps a `Loadable` to what a tab shows.
- `NeedsMeFeed.swift` — the "Friday Needs Me" list.
- `HandledFeed.swift` — `HandledRange`, `HandledFilter` and the "Friday Handled It" list.
- `TaskRowDisplay.swift` — the text and link of one row.
- `MainWindowModel.swift` — the feeds, the tab choice and the selection.
- `WindowFrameMemory.swift` — frame autosave.

### New Files (other)
- `app/Sources/FridayKit/Refresh/Loadable+Map.swift` — `Loadable.map`.
- `app/Sources/Friday/MainWindowView.swift`, `TaskListTab.swift`, `TaskRowView.swift`, `HandledFilterBar.swift`, `TabStateView.swift`, `DetailPlaceholder.swift`, `WindowAccessor.swift`, `StartEngineAction.swift`.
- `app/Tests/FridayKitTests/NeedsMeFeedTests.swift`, `HandledFeedTests.swift`, `TabContentTests.swift`, `TaskRowDisplayTests.swift`, `MainWindowModelTests.swift`, `WindowFrameMemoryTests.swift`, `NamesOnlyTests.swift`.

### Modified Files
- `app/Sources/Friday/FridayApp.swift` — builds `MainWindowModel`, shows `MainWindowView`, sets the default and minimum size.
- `app/Sources/Friday/RootView.swift` — deleted (FRI-23 asked for this).
- `app/Tests/FridayKitTests/SourceGuardTests.swift` — two more names-only cases.

## Implementation Details

### Tabs and text (`MainTab.swift`, `MainWindowText.swift`)

```swift
public enum MainTab: String, CaseIterable, Sendable {
    case needsMe, handled
    public var title: String      // "Friday Needs Me", "Friday Handled It"
    public var emptyMessage: String
}

public enum MainWindowText {
    public static let needsMeTitle = "Friday Needs Me"
    public static let handledTitle = "Friday Handled It"
    public static let engineNotRunning = "Friday's engine is not running"
    public static let startEngine = "Start Engine"
    public static let loadFailedHeading = "Friday could not load this list."
    public static let retry = "Retry"
    public static let needsMeEmpty = "Nothing needs you right now."
    public static let handledEmpty = "Friday has not finished any task in this period."
    public static let recentRange = "Last 7 days"
    public static let customRange = "Custom range"
    public static let searchPrompt = "Search by name"
}
```

### Loadable map (`Loadable+Map.swift`)

```swift
extension Loadable {
    public func map<T: Sendable>(_ transform: (Value) -> T) -> Loadable<T>
}
```
`.loading`, `.unreachable` and `.failed` pass through. `.loaded(v)` becomes `.loaded(transform(v))`. This is an extension. FRI-23's type is unchanged.

### Tab content (`TabContent.swift`)

```swift
public enum TabContent: Equatable, Sendable {
    case progress
    case engineNotRunning
    case failure(message: String)
    case empty(message: String)
    case rows([TaskRow])

    public static func make(_ state: Loadable<[TaskRow]>, tab: MainTab) -> TabContent
}
```
- `.loading` → `.progress` (04 FR-17).
- `.unreachable` → `.engineNotRunning` (04 FR-18).
- `.failed(m)` → `.failure(message: m)` (04 FR-19).
- `.loaded([])` → `.empty(message: tab.emptyMessage)` (04 FR-20).
- `.loaded(rows)` → `.rows(rows)`, in the order given.

Each tab follows its latest result. A list that loaded and then lost the engine shows `.engineNotRunning`, not the old rows, because 04 FR-18 says the tab shows the message in that case.

### Needs Me feed (`NeedsMeFeed.swift`)

```swift
@MainActor @Observable
public final class NeedsMeFeed {
    public typealias Fetch = @Sendable () async throws -> TaskList
    public private(set) var state: Loadable<[TaskRow]> = .loading
    public init(fetch: @escaping Fetch)
    public convenience init(client: EngineClient)   // { try await client.call(Api.tasksNeedsMe, EmptyParams()) }
    public func refresh() async
}
```
`refresh()` sets `state = await Loadable.capture { try await fetch().items }`. A `.loading` result (cancellation) does not replace a loaded value, the same rule as FRI-23's `EngineFeed`. FRI-25 reads `state` for the bounce (see Cross-plan notes).

### Handled feed (`HandledFeed.swift`)

```swift
public enum HandledRange: Equatable, Sendable {
    case recent
    case custom(firstDay: Date, lastDay: Date)
}

public struct HandledFilter: Equatable, Sendable {
    public static let maxSearchLength = 200
    public var range: HandledRange = .recent
    public var search: String = ""
    public init(range: HandledRange = .recent, search: String = "")
    public func query(calendar: Calendar) -> HandledQuery
}

@MainActor @Observable
public final class HandledFeed {
    public typealias Fetch = @Sendable (HandledQuery) async throws -> HandledList
    public private(set) var state: Loadable<HandledList> = .loading
    public private(set) var filter = HandledFilter()
    public var rows: Loadable<[TaskRow]> { state.map(\.items) }
    public init(fetch: @escaping Fetch, calendar: Calendar = .current)
    public convenience init(client: EngineClient, calendar: Calendar = .current)
    public func refresh() async
    public func setFilter(_ new: HandledFilter) async
}
```

`HandledFilter.query(calendar:)`:
- Search: trim whitespace and newlines, then keep the first 200 characters. Empty → `search: nil`.
- `.recent` → `from: nil, to: nil`. The engine applies its 7-day default and echoes the range back (FRI-13 `handledRange`).
- `.custom(firstDay, lastDay)` → `from = Timestamp(date: calendar.startOfDay(for: firstDay))` and `to = Timestamp(date: calendar.date(byAdding: .day, value: 1, to: calendar.startOfDay(for: lastDay))!)`. A missing date from `Calendar` is a programming error, so it traps rather than guessing. Both ends are Mike's local days, so a one-day range covers that whole local day. The picker keeps `firstDay <= lastDay` (see `HandledFilterBar`), so `from < to` always holds. If the engine still refuses, its message shows as a failure.

`refresh()`:
1. `let gen = generation; let q = filter.query(calendar:)`.
2. `let result = await Loadable.capture { try await fetch(q) }`.
3. If `gen != generation`, drop `result`. A newer filter replaced this one.
4. Otherwise apply it, with the same rule as `NeedsMeFeed` for `.loading`.

`setFilter(_:)`: if `new == filter`, do nothing. Otherwise set `filter`, `generation += 1`, `state = .loading`, then `await refresh()`. A new filter is a first load for that query, so the tab shows the progress indicator (04 FR-17) and never shows rows from the old range under the new controls.

Silent drop of a stale result, for these reasons:
- The result answers a filter Mike has already replaced, so showing it would show the wrong range.
- The refresh for the new filter is already running, and its result (rows or an error) will show.
- Nothing is lost: the next tick fetches the current filter again.

### Row display (`TaskRowDisplay.swift`)

```swift
public struct TaskRowDisplay: Equatable, Sendable {
    public let name: String
    public let jobName: String
    public let refText: String
    public let refURL: URL?
    public let updatedText: String
    public let notesLine: String?
    public var accessibilityLabel: String   // "<name>, <jobName>, <refText>, updated <updatedText>[, <notesLine>]"
    public var visibleStrings: [String]     // every string above, for the names-only checks
    public init(_ row: TaskRow, timeZone: TimeZone = .current, locale: Locale = .current)
}
```
- `name`, `jobName`, `refText` (`row.ref`) and `notesLine` (`row.notesFirstLine`, or nil when empty) are copied as sent (04 FR-4).
- `refURL` is `URL(string:)` of `row.refUrl` when its scheme is `https`, otherwise nil. The ref then shows as plain text. That is a quiet fallback, for these reasons:
  - The ref text is still shown, so Mike loses no information, only the click.
  - FRI-13 sends `ref_url` null for a ref it cannot link (such as a Shortcut ref with no story URL), so a missing link is a normal case.
  - Opening a non-https string from engine data in the browser would be a worse failure than not opening it.
- `updatedText` is `row.updatedAt.date.formatted(Date.FormatStyle(date: .abbreviated, time: .shortened, locale: locale, timeZone: timeZone))`.
- The handle is not a field, so no view can show it.

### Window model (`MainWindowModel.swift`)

```swift
@MainActor @Observable
public final class MainWindowModel {
    public let needsMe: NeedsMeFeed
    public let handled: HandledFeed
    public let refresh: RefreshLoop
    public var selectedTab: MainTab = .needsMe
    public var needsMeSelection: TaskHandle?
    public var handledSelection: TaskHandle?
    public init(needsMe: NeedsMeFeed, handled: HandledFeed, refresh: RefreshLoop)
    public convenience init(client: EngineClient, refresh: RefreshLoop)
    public func content(for tab: MainTab) -> TabContent
    public func retry()        // refresh.refreshNow()
}
```
- `init` registers two refreshers with `refresh.add`: `{ await needsMe.refresh(); pruneSelection() }` and `{ await handled.refresh(); pruneSelection() }`. Both tabs refresh on every tick, whichever is visible. A tab switch then never shows stale content, and FRI-25 always has a current Needs Me list. The change reaches the window within FRI-23's 2-second interval plus one read, under the 5-second limit (04 NFR).
- `pruneSelection()` sets a selection to nil when its handle is not in that tab's loaded rows. It leaves the selection alone while the tab is not `.loaded`, so a short engine restart does not lose it.
- `content(for:)` is `TabContent.make(needsMe.state, tab: .needsMe)` or `TabContent.make(handled.rows, tab: .handled)`.

### Window frame memory (`WindowFrameMemory.swift`)

```swift
@MainActor public protocol FrameAutosaving: AnyObject {
    func setFrameAutosaveName(_ name: NSWindow.FrameAutosaveName) -> Bool
    @discardableResult func setFrameUsingName(_ name: NSWindow.FrameAutosaveName) -> Bool
}
extension NSWindow: FrameAutosaving {}

public enum WindowFrameError: Error, Equatable { case nameInUse(String) }

@MainActor public enum WindowFrameMemory {
    public static let autosaveName = "FridayMainWindow"
    public static func attach(to window: some FrameAutosaving) throws
}
```
`attach` calls `setFrameUsingName(autosaveName)` first, which restores a saved frame if one exists. It then calls `setFrameAutosaveName(autosaveName)`, and throws `nameInUse` when that returns false. AppKit then saves the frame to the app's `UserDefaults` (bundle id `com.gravitycar.friday`) on every move and resize (04 FR-1). The window view calls it once, when the window first appears. A thrown error is logged with `os.Logger` (subsystem `com.gravitycar.friday`, category `window`) at `.fault`, and the window still works. Only the frame memory is lost, and only for that launch.

### Views (`app/Sources/Friday/`)

`FridayApp.swift` (changes):

```swift
@State private var main: MainWindowModel
// init: client = .live(); refresh = RefreshLoop(); feed = EngineFeed(client:); refresh.add { await feed.refresh() }
//       main = MainWindowModel(client: client, refresh: refresh); refresh.start()
Window("Friday", id: "main") { MainWindowView(model: main) }
    .defaultSize(width: 960, height: 620)
Settings { SettingsRoot() }
```
`EngineFeed` stays registered, for FRI-25.

`MainWindowView`: a `VStack(spacing: 0)` holding a `TabView(selection: $model.selectedTab)` with one `TaskListTab` per `MainTab`, each `.tabItem { Text(tab.title) }.tag(tab)`. `.frame(minWidth: 720, minHeight: 420)`. `.background(WindowAccessor { window in … })`, which calls `WindowFrameMemory.attach(to: window)` once in a `do`/`catch` and logs a thrown error at `.fault`, as described above. FRI-25 puts its status bar above the `TabView` in this `VStack`.

`TaskListTab(model:tab:)`: an `HSplitView` with the list side on the left (min width 420) and `DetailPlaceholder(selection:)` on the right. On the handled tab, the list side starts with `HandledFilterBar`. Below it, `switch model.content(for: tab)`:
- `.rows(rows)` → `List(selection: <the tab's selection binding>) { ForEach(rows, id: \.handle) { TaskRowView(display: TaskRowDisplay($0)).tag($0.handle) } }`.
- Every other case → `TabStateView`.

`TabStateView(content:retry:)`, centered:
- `.progress` → `ProgressView()`.
- `.engineNotRunning` → `Text(MainWindowText.engineNotRunning)` and, when `@Environment(\.startEngine)` is not nil, `Button(MainWindowText.startEngine) { startEngine.run() }`.
- `.failure(m)` → `Text(MainWindowText.loadFailedHeading)`, `Text(m).textSelection(.enabled)`, `Button(MainWindowText.retry, action: retry)`.
- `.empty(m)` → `Text(m).foregroundStyle(.secondary)`.

`TaskRowView(display:)`: line 1 is the name (`.headline`) and the updated time (`.secondary`, trailing). Line 2 is the job name, then the ref as `Link(display.refText, destination: url)` when `refURL` is set, otherwise `Text`. Line 3 is the notes line (`.secondary`, `lineLimit(1)`), only when present. `.accessibilityElement(children: .combine)` with `.accessibilityLabel(display.accessibilityLabel)`. Only standard controls are used, so keyboard selection and VoiceOver work (04 NFR).

`HandledFilterBar(feed:)`:
- `Picker` (segmented): `recentRange` or `customRange`.
- For a custom range, two date-only `DatePicker`s, "From" and "To". "From" takes `in: ...lastDay`, and "To" takes `in: firstDay...`, so the range cannot be reversed. On switching to custom, both start at the days of the last loaded `HandledList.from` and `.to` (the engine's echo), or today when nothing has loaded.
- `TextField(MainWindowText.searchPrompt, text: $searchText)`, with `.onChange(of: searchText)` capping it at `maxSearchLength`.
- The view holds `searchText` locally and calls `feed.setFilter` from `.task(id: searchText)` after `try await Task.sleep(for: .milliseconds(300))`, so typing is debounced. Range changes call `setFilter` at once.

`DetailPlaceholder(selection:)`: `Text("Select an item to see its details.")` when nothing is selected, and an empty view otherwise. FRI-24b replaces it.

`StartEngineAction.swift`:

```swift
struct StartEngineAction { let run: @MainActor () -> Void }
extension EnvironmentValues { @Entry var startEngine: StartEngineAction? = nil }
```
FRI-25 supplies the action (it owns `<command> start`, per FRI-15).

`WindowAccessor`: an `NSViewRepresentable` whose `NSView` subclass overrides `viewDidMoveToWindow()` and calls `onWindow(window)` once, when the window is first non-nil.

## Error Handling
- The engine is not reachable or answers with no reply in time → the tab shows "Friday's engine is not running", never an empty list.
- The engine refuses, or its answer is off-contract → the tab shows the error text and Retry, never an empty list. Retry calls `refreshNow()`.
- A result for a replaced filter → dropped (reasons above).
- `ref_url` missing or not https → the ref shows as plain text (reasons above).
- The frame autosave name is already in use → logged at `.fault`, and the window still opens.

## Unit Test Specifications
All tests use Swift Testing, marked `@MainActor` where they touch feeds. They run through `app/scripts/check.sh`. Feeds are tested with `FakeEngineServer.fixtureReplay` through a real `EngineClient` (this is the "seeded engine" of 04 AT-1), or with a fetch closure the test controls.

### `NeedsMeFeed` (04 AT-1)
| Case | Setup | Expected |
|---|---|---|
| Lists the engine's items in order | fixture `three-items` | `.loaded`, names equal the fixture rows' names in fixture order |
| Empty list | fixture `empty` | `TabContent.empty("Nothing needs you right now.")` |
| Sends no params | recorded request | method `tasks.needsMe`, params `{}` |
| Cancellation keeps the list | loaded, then a fetch throwing `CancellationError` | still `.loaded` |

### `HandledFeed` and `HandledFilter` (04 AT-1)
| Case | Input | Expected |
|---|---|---|
| Default sends no range | `HandledFilter()` | query encodes to `{}`; fixture `default-range` loads its items |
| Search is sent | search `"ion"` | `{"search":"ion"}`; fixture `search` loads |
| Blank search | `"   "` | `{}` |
| Search trimmed | `"  ion \n"` | `{"search":"ion"}` |
| Search capped | 250 × `"a"` | `search` has 200 characters |
| Custom range uses local days | calendar in `America/Los_Angeles`, Dec 1 to Dec 3 2026 | `from` `2026-12-01T08:00:00.000Z`, `to` `2026-12-04T08:00:00.000Z` |
| One-day range | first and last day the same | `to` is 24 hours after `from` |
| New filter shows progress | loaded, then `setFilter` with a fetch the test holds | `state == .loading` until released |
| Stale result dropped | fetch A held, `setFilter` B, then release A, then B | final state is B's result |
| Same filter does nothing | `setFilter(filter)` | no fetch |
| Engine refusal | fetch throws `.api(invalid_value, "The start of the range must be before its end.")` | `.failure` with that message |

### `TabContent` (04 AT-6)
| Case | Expected |
|---|---|
| Loading, both tabs | `.progress` |
| Unreachable, both tabs | `.engineNotRunning` |
| Failed | `.failure` with the message unchanged |
| Empty Needs Me | `.empty("Nothing needs you right now.")` |
| Empty Handled It | `.empty("Friday has not finished any task in this period.")` |
| Four states are distinct | the four contents differ pairwise, and only `.loaded` with items gives `.rows` |
| Lost engine after a load | model loaded, then the fetch throws unreachable | `.engineNotRunning`, not rows |

### `TaskRowDisplay`
| Case | Expected |
|---|---|
| Fields copied | name, job name, ref and notes line equal the row's |
| Link present | `ref_url` https → `refURL` set |
| No link | `ref_url` null → `refURL` nil, `refText` still the ref |
| Non-https link | `"javascript:x"` → `refURL` nil |
| Empty notes | `notesFirstLine ""` → `notesLine` nil, and the label has no trailing comma |
| Time format | `en_US_POSIX`, UTC, `2026-12-13T15:04:05.123Z` → a string containing `Dec 13, 2026` and `3:04` |

### `MainWindowModel`
| Case | Expected |
|---|---|
| Registers both lists | one `RefreshLoop` tick calls both fetches once |
| Selection kept | selected handle still in rows → unchanged |
| Selection cleared | selected handle gone from loaded rows → nil |
| Selection kept while unreachable | → unchanged |
| Retry | `retry()` runs one extra tick |

### `WindowFrameMemory`
| Case | Expected |
|---|---|
| Restores, then saves | fake records `setFrameUsingName("FridayMainWindow")`, then `setFrameAutosaveName("FridayMainWindow")` |
| Name in use | fake returns false → throws `nameInUse("FridayMainWindow")` |

### Names only (`NamesOnlyTests.swift`, `SourceGuardTests.swift`) (02 AT-9, app part)
| Case | Expected |
|---|---|
| No handle in row text | for every `TaskRow` in every fixture (`tasks.needsMe`, `tasks.handled`, `tasks.get`'s `task`, `tasks.done`, `tasks.dismiss`, `tasks.approve`), no `visibleStrings` entry or `accessibilityLabel` contains the handle's raw value or `tk_` |
| No id field in row types | `Mirror` of a decoded `TaskRow`, `TaskLink` and `TaskDetail` has no child label `id`, `taskId` or `parentId` |
| Fixed strings hold no number | each `MainWindowText` string and `MainTab.title` contains no digit, except `recentRange`'s `7` |
| Sources never render a handle | no file under `app/Sources/` matches `handle.rawValue`, `handle\)`-in-interpolation (`\\\([^)]*handle[^)]*\)`) or `Text(.*handle` |
| Rows identified by handle only | `TaskListTab.swift` contains `id: \.handle` |

### Key scenario: Mike searches the handled list
Setup: `fixtureReplay` server and a loaded default list.
Action: `setFilter(HandledFilter(search: "ion"))`.
Expected: the server records `{"search":"ion"}`. The state goes `.loading`, then `.loaded` with the `search.json` items. A periodic tick that started before the change finishes after it and does not overwrite the result.

## Notes
- Commit/MR title: `feat(app): add the main window's task lists and states`.
- Build check: `app/scripts/check.sh`, then `app/scripts/install-app.sh --no-install`.
- State handling reuses FRI-23's `Loadable` and `RefreshLoop`. No new loading or error mechanism is added. `TabContent` is only the mapping from those states to 04's messages.
- The "time of its last change" is `updated_at`, shown in local time. The engine sets it.
- SwiftUI may also restore window frames by itself. Calling `setFrameUsingName` after the window appears makes the AppKit autosave the one that wins. FRI-29's runbook checks this live (see Asks).
- No secret is involved.

## Cross-plan notes
- FRI-23 (followed): `RootView` is deleted and replaced by `MainWindowView`. Both lists register through `RefreshLoop.add`. States come from `Loadable`. Frame memory uses the bundle's `UserDefaults` through AppKit autosave. `EngineFeed` stays registered.
- FRI-23 (extended): `Loadable` gains a `map` extension in a new file. Its cases and `capture` are unchanged.
- FRI-2 and FRI-13 (followed): `tasks.handled` with no `from` and `to` gets the engine's 7-day default. A custom range is sent as two `Timestamp`s at local midnight, and the engine's own checks still apply.
- 04 FR-18's Start Engine button is drawn here but run by FRI-25, through the `startEngine` environment value. Until FRI-25 is built, the unreachable state shows only the message.
- Ask: to FRI-24b: replace `DetailPlaceholder` with the detail pane bound to `model.needsMeSelection` and `model.handledSelection`. Add the row actions and the per-row error in `TaskRowView`, and call `model.refresh.refreshNow()` after Done, Dismiss and Approve. Build any new row text through `TaskRowDisplay`, so the names-only checks cover it.
- Ask: to FRI-25: set `.environment(\.startEngine, …)` on `MainWindowView`, and put the status bar above the `TabView`. Detect new items for the bounce and sound from `model.needsMe.state` handles. Never show a handle.
- Ask: to FRI-29: in the manual app runbook, move and resize the window, quit and relaunch, and check that it reopens at the same place and size.

## Code Comment Guidelines
Avoid comments in code. Details around why code was written or what it does belong in the git commit, not in the source files. Comments which are absolutely vital (security warnings, "do not edit" notes, a `gitleaks:allow` suppression marker on a fixture value) may be included in the source files. So-called 'step comments', i.e. '// initialize connection', '// provide user name', etc. should never be placed in source files. Never reference a spec, plan, or decision-record ID in a code comment, such as '// per AC-3' or '// see D-10'. The ID means nothing to a reader without that document open, and that context belongs in the plan or the git commit, not the source file. This rule applies equally to test names and descriptions (`@Test("...")`, `@Suite("...")`). Name the behavior under test, never the criterion or plan ID.
