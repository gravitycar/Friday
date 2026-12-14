# Implementation Plan: FRI-26 — Settings window

## Executive Summary
This plan fills in the Friday app's Settings window, the one that opens with Command-comma. A Jobs tab lists the five jobs. For each job, Mike can turn it on or off, switch between dry-run and live, and change its schedule, time zone, model and budget. As he types, the engine checks the value. Before anything is saved, Mike sees why a bad value is refused, and he sees the next three times a schedule will run, in his local time. Each job also has Edit Prompt…, which opens its `job.md` in his editor, and Show Job Folder, which opens the folder in Finder. An Engine tab holds the run limits for the Mac and for Bartleby, and the path of the Friday checkout. The app checks nothing itself. The engine checks every value and writes the file, so `job.md` stays the only place job settings live.

## Spec Context
04 FR-15 and FR-16 call for a standard Settings window that edits each job's settings as 06 FR-12 to FR-15 define, plus the Mac run limit (02 FR-18; Bartleby runs one task at a time with no limit setting, D-38) and the checkout path (06 FR-6). The engine already serves `jobs.list`, `jobs.checkField`, `jobs.setField`, `settings.get` and `settings.set` (FRI-2, FRI-13), and FRI-4's writer changes only one line. This item is the app side: views, edit state and the Finder and editor hand-offs.

Catalog item: FRI-26 — Settings window
Specification section: 04 FR-15, FR-16, NFR (standard controls, 5-second refresh); 06 FR-12 to FR-15; 02 FR-18; D-32 (ad-hoc shows mode, model and budget, with no schedule)
Acceptance criteria addressed: 04 AC-7 — Settings apply (app side: the exact `jobs.setField` request, and the returned view shown; the engine side is FRI-13's key scenario)

Constraints observed:
- 04 DO-NOT-2 (no task rules in the app): the app shows the fields in `JobView.editable_fields`, in the order the engine sends them. It shows `next_runs` as sent, and the engine's refusal text unchanged. The app only turns text into the value's type (a number for budget and limits). Validity, ranges, cron, time zones and model aliases are all left to the engine.
- 06 DO-NOT-2 (no second copy of job settings): the app persists nothing. Drafts live in memory and are cleared when the window closes. Nothing goes to `UserDefaults`. Every value shown comes from the latest `jobs.list` or `jobs.setField` answer.
- 06 DO-NOT-1: the only edits offered are the six `JobField` cases. There is no control for a profile, an action or a command line.
- 04 DO-NOT-1, 01 DO-NOT-7: the window is FRI-23's existing `Settings` scene. No menu bar item is added.
- 01 DO-NOT-1 to DO-NOT-6: the window makes no GitLab call and holds no credential or secret.
- 01 DO-NOT-8: nothing is installed. Edit Prompt… and Show Job Folder only open files.

## Dependencies
- Blocked by: FRI-23, FRI-25 (and through it FRI-24a). From FRI-23 this plan uses:
  - `EngineClient`, `Api.jobsList`, `jobsCheckField`, `jobsSetField`, `settingsGet`, `settingsSet`.
  - The types `JobView`, `JobFields`, `JobProblem`, `JobField`, `JobKey`, `JobMode`, `JobFieldChange`, `EngineSettings`, `EngineSettingChange`, `RepoView`, `Timestamp`, `EngineClientError`, `ApiError`.
  - `Loadable` (`capture`) and `RefreshLoop` (`add`, `refreshNow`, `Sleeper`).
  - The test support `FakeEngineServer`, `ContractFixtures` and `RepoPaths`.
- From FRI-24a and FRI-25 this plan reuses `MainWindowText.engineNotRunning`, `MainWindowText.startEngine`, `StartEngineAction` and the `startEngine` environment value (FRI-24a), and the `controls` model that supplies it in `FridayApp` (FRI-25).
- Engine behavior relied on (FRI-13 and FRI-4):
  - `jobs.checkField` validates and writes nothing.
  - `jobs.setField` returns the new `JobView`.
  - `invalid_value` carries a readable message.
  - `JobView.settings` is null when a job has no good version, and `editable_fields` is then full.
  - `ad-hoc` has `editable_fields` `mode`, `model`, `budget_usd`.
  - `settings.set` on `checkout_path` makes the engine reload its jobs.
- Uses: SwiftUI, AppKit (`NSWorkspace`, `NSOpenPanel`), Foundation `Date.FormatStyle`. No new package.

## File Changes

### New Files (`app/Sources/FridayKit/Settings/`)
- `SettingsText.swift` — every user-facing string, and `message(for:)`.
- `FieldDraft.swift` — `JobFieldKey`, `EngineSettingField`, `FieldDraft`, `DraftState`.
- `FieldText.swift` — values to text, and text to typed changes.
- `JobDisplay.swift` — field labels, the problem lines and the next-run lines.
- `JobFolderOpener.swift` — the `JobFolderOpening` protocol and `WorkspaceJobFolderOpener`.
- `JobSettingsModel.swift`, `EngineSettingsModel.swift`, `SettingsModel.swift`.

### New Files (other)
- `app/Sources/Friday/JobsSettingsTab.swift`, `JobSettingsForm.swift`, `TextFieldRow.swift`, `EngineSettingsTab.swift`, `SettingsStateView.swift`.
- `app/Tests/FridayKitTests/Support/FixtureRouter.swift`.
- `app/Tests/FridayKitTests/FieldTextTests.swift`, `JobDisplayTests.swift`, `JobSettingsModelTests.swift`, `EngineSettingsModelTests.swift`, `SettingsModelTests.swift`, `JobFolderOpenerTests.swift`.

### Modified Files
- `app/Sources/Friday/SettingsRoot.swift` — FRI-23's empty `Form` becomes the two tabs (FRI-23 asked for this).
- `app/Sources/Friday/FridayApp.swift` — builds `SettingsModel` and passes it, with the `startEngine` value, to the `Settings` scene.

## Implementation Details

### Draft types (`FieldDraft.swift`)

```swift
public struct JobFieldKey: Hashable, Sendable { public let job: JobKey; public let field: JobField }
public enum EngineSettingField: String, CaseIterable, Sendable { case runLimitMac, checkoutPath }

public enum DraftState: Equatable, Sendable {
    case editing                         // typed; check not yet answered
    case checking
    case accepted(nextRuns: [Timestamp]) // engine check passed
    case refused(String)                 // local parse or engine refusal, shown under the field
    case saving
}
public struct FieldDraft: Equatable, Sendable {
    public internal(set) var text: String
    public internal(set) var state: DraftState
    var generation: Int
}
```

The two code comments above are for the plan only. They are not copied into source.

### Text and parsing (`FieldText.swift`)

```swift
public struct FieldInputError: Error, Equatable, Sendable { public let message: String }
public enum FieldText {
    public static func value(_ fields: JobFields?, _ field: JobField) -> String
    public static func jobChange(_ key: JobFieldKey, text: String) throws(FieldInputError) -> JobFieldChange
    public static func value(_ settings: EngineSettings, _ field: EngineSettingField) -> String
    public static func engineChange(_ field: EngineSettingField, text: String) throws(FieldInputError) -> EngineSettingChange
    static let budgetStyle: FloatingPointFormatStyle<Double>   // en_US_POSIX, no grouping, 0...2 fraction digits
}
```
- `value`:
  - `schedule`, `timezone` and `model` → the string, or `""` when nil or when `fields` is nil.
  - `budget_usd` → `budgetStyle`, so 5 shows "5" and 2.5 shows "2.5".
  - `enabled` and `mode` → `""`, since those use pickers.
- `jobChange`: the text is trimmed first.
  - Empty → `FieldInputError(SettingsText.enterValue)`.
  - `schedule`, `timezone` and `model` → the matching case with the trimmed text.
  - `budget_usd`: one leading `$` is dropped, then the text goes through `Double(_:)`. Nil or not finite → `SettingsText.enterDollars`. Zero or negative goes to the engine, which owns the "above 0" rule.
  - `enabled` and `mode` → `FieldInputError("<field> is not a text field")`. This is a loud failure for a programming mistake. The views never call it.
- Engine fields:
  - The Mac run limit is trimmed and parsed with `Int(_:)`. Nil → `SettingsText.enterWholeNumber`. The 1 to 16 range is the engine's.
  - `checkoutPath`: trimmed, must not be empty, and is sent as typed (FRI-4 expands `~`).

### Display (`JobDisplay.swift`)

```swift
public enum JobDisplay {
    public static func label(_ field: JobField) -> String
    public static func modeLabel(_ mode: JobMode) -> String      // "Dry run", "Live"
    public static func problemLines(_ problem: JobProblem) -> [String]
    public static func runLines(_ runs: [Timestamp], timeZone: TimeZone = .current, locale: Locale = .current) -> [String]
    public static func runStyle(timeZone: TimeZone, locale: Locale) -> Date.FormatStyle
}
```
- `label`: Enabled, Mode, Schedule, Time zone, Model, Budget per run (USD).
- `problemLines`:
  - Line 1 is `"<file>, line <n>: <message>"`. It becomes `"<file>, <field>: <message>"` when `line` is nil and `field` is set, or `"<file>: <message>"` when both are nil.
  - Line 2 is `SettingsText.usingLastGood` when `using_last_good` is true, otherwise `SettingsText.notRunning`.
- `runStyle`: `.dateTime.weekday(.abbreviated).month(.abbreviated).day().hour().minute()`, with the given zone and locale. This is the local-time display that 06 FR-14 asks for.
- `runLines` maps each `Timestamp.date` through that style. It never sorts or drops entries.

### Opener (`JobFolderOpener.swift`)

```swift
public protocol JobFolderOpening: Sendable {
    @MainActor func openInEditor(_ file: URL) throws(OpenFailure)
    @MainActor func showInFinder(_ folder: URL) throws(OpenFailure)
}
public struct OpenFailure: Error, Equatable, Sendable { public let message: String }
public struct WorkspaceJobFolderOpener: JobFolderOpening {
    public init(fileManager: FileManager = .default)
}
```
- `openInEditor`:
  - If the file is not a regular file, throw "<path> is missing."
  - Otherwise call `NSWorkspace.shared.open(file)`. That opens `job.md` in the default app for `.md` files, which is Mike's editor (06 FR-15).
  - If it returns false, throw "macOS could not open <path>."
- `showInFinder`: the folder must be a directory, or it throws "<path> is missing." It then calls `NSWorkspace.shared.open(folder)`, which opens a Finder window on the folder. A false result throws "macOS could not open the folder."
- FRI-24b's `URLOpening` is not reused. Its `.file` case reveals a file in its parent folder, but 06 FR-15 asks to open the file in an editor and the folder itself.

### Job settings model (`JobSettingsModel.swift`)

```swift
@MainActor @Observable
public final class JobSettingsModel {
    public static let checkDelay: Duration = .milliseconds(400)
    public private(set) var jobs: Loadable<[JobView]> = .loading
    public var selection: JobKey?
    public private(set) var drafts: [JobFieldKey: FieldDraft] = [:]
    public private(set) var choiceErrors: [JobFieldKey: String] = [:]
    public private(set) var pendingChoices: Set<JobFieldKey> = []
    public private(set) var openError: String?
    public init(client: EngineClient, opener: any JobFolderOpening = WorkspaceJobFolderOpener(),
                sleep: @escaping RefreshLoop.Sleeper = { try await Task.sleep(for: $0) })
    public var selectedJob: JobView? { get }
    public func refresh() async
    public func text(for key: JobFieldKey) -> String
    public func edit(_ key: JobFieldKey, text: String)
    public func revert(_ key: JobFieldKey)
    public func save(_ key: JobFieldKey) async
    public func choose(_ change: JobFieldChange) async
    public func editPrompt(_ job: JobView)
    public func showFolder(_ job: JobView)
    public func clearDrafts()
}
```
`refresh()`:
- Sets `jobs = await Loadable.capture { try await client.call(Api.jobsList, EmptyParams()).jobs }`.
- A `.loading` result (cancellation) does not replace loaded jobs. This is the same rule as FRI-23's `EngineFeed`.
- When the jobs load and `selection` is nil or not among them, `selection` becomes the first job's key. This is a selection default, not a filter.

`text(for:)`: the draft's text if a draft exists, otherwise `FieldText.value(job.settings, field)`. A refresh never overwrites what Mike is typing.

`edit(key, text)`:
1. Cancel the key's pending check task.
2. If `text` equals the engine value, remove the draft and stop.
3. Store the draft with `generation + 1` and state `.editing`.
4. Try `FieldText.jobChange`. A `FieldInputError` sets `.refused(message)` and nothing is sent.
5. Otherwise start a task: `try await sleep(checkDelay)`, set `.checking`, then call `client.call(Api.jobsCheckField, change)`.
   - Success sets `.accepted(nextRuns: result.nextRuns)`.
   - A thrown error sets `.refused(SettingsText.message(for: error))`.
   - A result is applied only if the draft's generation is unchanged, so a stale answer never lands on newer text.

`save(key)`:
1. Do nothing without a draft, or while the draft is `.saving`.
2. Cancel the check task, then parse. A parse failure gives `.refused`.
3. Set `.saving` and call `client.call(Api.jobsSetField, change)`.
4. Success replaces the `JobView` with the same key in the loaded `jobs` array with the returned view, and removes the draft. The new `next_runs` therefore show at once (04 AC-7).
5. Failure sets `.refused(message)` and keeps the text, so Mike can fix it (06 FR-14).
6. Save is allowed after a refused check. The engine answers again, and nothing is written unless it accepts.

`choose(change)` is used for `enabled` and `mode`, which take effect at once, like a standard macOS settings toggle:
1. Clear `choiceErrors[key]` and insert the key into `pendingChoices`.
2. Call `jobsSetField`.
3. Success replaces the view. Failure sets `choiceErrors[key]`.
4. Remove the key from `pendingChoices`.

The picker is bound to the engine's value, so after a failure it shows the old value again.

`editPrompt(job)` and `showFolder(job)`:
- Set `openError = nil`.
- Call the opener with `URL(fileURLWithPath: job.jobFile)` or `URL(fileURLWithPath: job.folder, isDirectory: true)`.
- An `OpenFailure` sets `openError = failure.message`.

`clearDrafts()` cancels every check task, then empties `drafts`, `choiceErrors` and `openError`.

### Engine settings model (`EngineSettingsModel.swift`)

```swift
@MainActor @Observable
public final class EngineSettingsModel {
    public private(set) var settings: Loadable<EngineSettings> = .loading
    public private(set) var drafts: [EngineSettingField: FieldDraft] = [:]
    public init(client: EngineClient, checkoutChanged: @escaping @MainActor () async -> Void)
    public func refresh() async
    public func text(for field: EngineSettingField) -> String
    public func edit(_ field: EngineSettingField, text: String)
    public func revert(_ field: EngineSettingField)
    public func save(_ field: EngineSettingField) async
    public func clearDrafts()
}
```
- `refresh` follows the `JobSettingsModel` rules, with `Api.settingsGet`.
- `edit` stores the draft as `.editing`, or as `.refused` on a parse failure. The engine has no check method for these fields, so nothing is sent until save.
- `save`:
  - Parse, set `.saving`, then call `Api.settingsSet`.
  - Success sets `settings = .loaded(result)` and removes the draft. For `checkoutPath`, it then awaits `checkoutChanged()`, because the engine has reloaded the job folders from the new checkout.
  - Failure sets `.refused(message)`. For example, the engine says a folder has no `jobs/` folder.

### Coordinator (`SettingsModel.swift`)

```swift
@MainActor @Observable
public final class SettingsModel {
    public let jobs: JobSettingsModel
    public let engine: EngineSettingsModel
    public private(set) var isActive = false
    public init(jobs: JobSettingsModel, engine: EngineSettingsModel, refresh: RefreshLoop)
    public convenience init(client: EngineClient, refresh: RefreshLoop)
    public func activate()
    public func deactivate()
}
```
- `init` registers one refresher with `refresh.add`: `guard isActive else { return }`, then `await jobs.refresh()` and `await engine.refresh()` in a task group. This adds no engine traffic while the window is closed. While it is open, a change made elsewhere, such as Mike editing `job.md` by hand, shows within FRI-23's 2-second tick (04 NFR).
- The convenience `init` creates `jobs` first, then `engine` with `checkoutChanged: { [weak jobs] in await jobs?.refresh() }`.
- `activate()` sets `isActive = true` and calls `refresh.refreshNow()`.
- `deactivate()` sets `isActive = false` and calls `clearDrafts()` on both models. An unsaved draft is dropped when the window closes, and nothing is persisted (06 DO-NOT-2).

### Text (`SettingsText.swift`)

```swift
public enum SettingsText {
    public static let jobsTab = "Jobs", engineTab = "Engine"
    public static let editPrompt = "Edit Prompt…", showJobFolder = "Show Job Folder"
    public static let save = "Save", revert = "Revert", choose = "Choose…"
    public static let on = "On", off = "Off"
    public static let nextRuns = "Next runs", nextRunsWithChange = "Next runs with this change"
    public static let noUpcomingRuns = "No upcoming runs."
    public static let noSchedule = "Ad-hoc tasks run when you create them, so this job has no schedule."
    public static let checking = "Checking…"
    public static let usingLastGood = "Friday keeps using the last good version until you fix the file."
    public static let notRunning = "This job does not run until you fix the file."
    public static let runLimitMac = "Mac runs at once"
    public static let bartlebyOneAtATime = "Bartleby: one task at a time"
    public static let checkoutPath = "Friday checkout"
    public static let repos = "Repos", testOnly = "test only"
    public static let enterValue = "Enter a value."
    public static let enterDollars = "Enter an amount in US dollars, such as 5."
    public static let enterWholeNumber = "Enter a whole number, such as 2."
    public static let engineUnreachable = "Friday could not reach the engine."
    public static let loadFailedHeading = "Friday could not load its settings."
    public static func message(for error: any Error) -> String
}
```
`message(for:)` maps errors like this:
- `.api(e)` → `e.message`, unchanged.
- `.unreachable` → `engineUnreachable`.
- `.protocolViolation(m)` → "Friday could not read the engine's answer: m".
- `.configuration(m)` → `m`.
- Anything else → `String(describing:)`.

`noSchedule` is shown when a job's `editable_fields` has no `schedule`, which today means `ad-hoc` (D-32). It is chosen from the engine's affordance, never from the job key.

### Views (`app/Sources/Friday/`)

`SettingsRoot(model: SettingsModel)` is a `TabView` with `JobsSettingsTab(model: model.jobs)` (`.tabItem { Label(SettingsText.jobsTab, systemImage: "list.bullet") }`) and `EngineSettingsTab(model: model.engine)` (`"gearshape"`). It has `.frame(width: 720, height: 480)`, `.onAppear { model.activate() }` and `.onDisappear { model.deactivate() }`.

`SettingsStateView(state:retry:)` handles the states other than loaded:
- `.loading` → `ProgressView()`.
- `.unreachable` → `Text(MainWindowText.engineNotRunning)`, plus a `Start Engine` button when `@Environment(\.startEngine)` is set.
- `.failed(m)` → `Text(SettingsText.loadFailedHeading)`, `Text(m).textSelection(.enabled)` and a `Retry` button that calls the passed closure (`refresh.refreshNow()` through the model's owner; `SettingsRoot` passes `{ model.activate() }`).

`JobsSettingsTab`: an `HSplitView`. On the left (width 170 to 220) is `List(selection: $model.selection) { ForEach(jobs, id: \.key) { Text($0.name).tag($0.key) } }`, in the engine's order. On the right is `JobSettingsForm(model:job:)` for `selectedJob`. A state other than loaded shows `SettingsStateView`.

`JobSettingsForm` is a `Form` with `.formStyle(.grouped)`:
1. When `job.problem` is set, a section shows each `JobDisplay.problemLines` line, the first with `Image(systemName: "exclamationmark.triangle")` and both with `.textSelection(.enabled)`.
2. A section with one row per field in `job.editableFields`, in that order:
   - `enabled` → `Picker(label, selection:)` with `.segmented` style, tags `Optional(true)` "On" and `Optional(false)` "Off". It is bound to `job.settings?.enabled`, and its setter calls `Task { await model.choose(.enabled(job.key, new)) }`. It is disabled while the key is in `pendingChoices`, and `choiceErrors[key]` shows under it in red caption text. When settings is nil, nothing is selected.
   - `mode` → the same pattern, with `JobMode` tags labelled through `JobDisplay.modeLabel`.
   - Every other field → `TextFieldRow`.
3. A section titled `nextRuns`, or `nextRunsWithChange` when the `schedule` or `timezone` draft is `.accepted`:
   - If `editable_fields` has no `schedule` → `noSchedule`.
   - Otherwise it shows `JobDisplay.runLines` of the accepted preview, or of `job.nextRuns`, or `noUpcomingRuns` when there are none.
4. Buttons `Edit Prompt…` and `Show Job Folder`, then `openError` in red caption text when set.

`TextFieldRow(label:text:draft:onEdit:onSave:onRevert:)`:
- A `LabeledContent(label)` holding a `TextField` bound through `Binding(get: text, set: onEdit)`, with `.onSubmit(onSave)` and `.onExitCommand(perform: onRevert)` (Escape).
- When a draft exists, `Save` and `Revert` buttons follow (`.controlSize(.small)`). Save is disabled while `.saving`.
- A caption under the row depends on the draft state:
  - `.checking` → `checking`.
  - `.refused(m)` → `m` in red, with `.textSelection(.enabled)` and `.accessibilityLabel("\(label): \(m)")`.
  - `.saving` → a small `ProgressView`.
- The job form and the engine tab both use it.

`EngineSettingsTab` is a `Form` with `.formStyle(.grouped)`:
- `TextFieldRow` for `runLimitMac`.
- A read-only `Text(SettingsText.bartlebyOneAtATime)` row. It is fixed text, not an editable field, and not read from the engine settings (D-38, FRI-17's ask).
- `checkoutPath`, plus a `Choose…` button. It opens `NSOpenPanel` with `canChooseDirectories = true`, `canChooseFiles = false` and `allowsMultipleSelection = false`. On OK it calls `model.edit(.checkoutPath, text: url.path)` and then `await model.save(.checkoutPath)`.
- A read-only `repos` section with one `Text` per `RepoView`: `"<project> · <default_branch>"`, with `" · test only"` appended when `test_only` is true.

Only standard controls are used, so Tab, Return, Escape and VoiceOver work (04 NFR).

`FridayApp.swift` changes, after FRI-25's setup:

```swift
@State private var settings: SettingsModel
// init: settings = SettingsModel(client: client, refresh: refresh)   — before refresh.start()
Settings {
    SettingsRoot(model: settings)
        .environment(\.startEngine, StartEngineAction { controls.tap(.startEngine) })
}
```

## Error Handling
- The engine refuses a value (`invalid_value`, `not_allowed`) → its message under the field, unchanged. The draft is kept, and `job.md` is not written (06 FR-14).
- Text that is not a number in the budget or a limit → a local message, and no request is sent.
- The engine is unreachable during a check or save → "Friday could not reach the engine." under the field. The next tick shows the tab's not-running state with Start Engine.
- `jobs.list` or `settings.get` fails (for example a broken `settings.json`, or no checkout) → `SettingsStateView` failure with Retry. The two tabs fail on their own, so Mike can still fix the checkout path when the jobs cannot load.
- An off-contract answer → `Loadable.failed` or a refused draft naming the method and field (FRI-23's `protocolViolation`).
- A `job.md` or folder that is missing, or that macOS will not open → the opener's message under the buttons. Nothing is created.
- A choice that fails → the picker returns to the engine's value, and the error shows under it.
- `FieldText.jobChange` called for `enabled` or `mode` → throws loudly. This is a programming error.

## Unit Test Specifications
All tests use Swift Testing through `app/scripts/check.sh`, and are marked `@MainActor` where they touch models. Engine calls go through a real `EngineClient` on `FakeEngineServer`.

`Support/FixtureRouter.swift`: `FixtureRouter.replies(_ table: [String: [FixtureReply]]) -> (String) -> FakeReply`.
- It parses each request line and looks up its `method`.
- It answers with the next queued `FixtureReply` for that method: `.fixture("<folder>/<file>.json")` (the fixture's response, with `rid` rewritten), `.ok(JSONValue)`, `.error(code, message, field)` or `.silent`. The last entry repeats.
- It records each request's `method` and `params` as a `JSONValue`.
- An unknown method gets `engine_error` "no route for <method>", so a missing route fails loudly.
- It exists because `fixtureReplay` needs params identical to a fixture's, and edits send params the tests choose.

### `FieldText`

| Case | Input | Expected |
|---|---|---|
| Budget shown plainly | `budget_usd` 5, then 2.5 | "5", "2.5" |
| Null settings | `nil` fields, `schedule` | `""` |
| Ad-hoc schedule | `JobFields` with `schedule` nil | `""` |
| Schedule change | "  0 8 * * 1-5 " for `reviews` | `.schedule(.reviews, "0 8 * * 1-5")` |
| Dollar sign | "$5" | `.budgetUsd(_, 5)` |
| Not a number | "five" | throws `enterDollars` |
| Zero passes through | "0" | `.budgetUsd(_, 0)` (the engine refuses it) |
| Empty | "   " | throws `enterValue` |
| Picker field | key with `.enabled` | throws naming `enabled` |
| Limit | "3", then "2.5" | `.runLimitMac(3)`, then throws `enterWholeNumber` |
| Checkout | "~/projects/Friday" | `.checkoutPath("~/projects/Friday")` |

### `JobDisplay`

| Case | Expected |
|---|---|
| Problem with line | `file` "jobs/pipelines/job.md", line 4 → "jobs/pipelines/job.md, line 4: <message>" |
| Problem with field only | → "jobs/pipelines/job.md, schedule: <message>" |
| Last good | `using_last_good` true → second line `usingLastGood`; false → `notRunning` |
| Local time | "2026-12-14T15:30:00.000Z" in `America/Los_Angeles`, `en_US` → equals that date formatted with `runStyle`, and contains "Dec 14" and "7:30" |
| Order kept | three timestamps given out of order → three lines in the given order |
| Mode labels | `.dryRun` "Dry run", `.live` "Live" |

### `JobSettingsModel` (zero-length sleeper)

| Case | Setup | Expected |
|---|---|---|
| List loads | `jobs.list` → `all-jobs.json` | five jobs in fixture order; `selection` is the first key |
| Ad-hoc fields | same | `ad-hoc` view's `editableFields` is `mode`, `model`, `budget_usd` (the form shows no schedule) |
| No good version | `jobs.list` → `no-good-version.json` | `settings` nil; `text(for:)` is `""`; `problem` set |
| Typing checks | `edit(reviews.schedule, "0 8 * * 1-5")`; `jobs.checkField` → `schedule.json` | request params `{job: "reviews", field: "schedule", value: "0 8 * * 1-5"}`; state `.accepted` with the fixture's three times |
| Refused check | `jobs.checkField` → `.error(invalid_value, "Invalid value for minute: 61", "schedule")` | `.refused("Invalid value for minute: 61")`; no `jobs.setField` request |
| Stale check dropped | first check `.silent` until the second edit; second answers | the state reflects the second text only |
| Back to engine value | edit, then edit back to the original text | draft removed; no check sent for the second edit |
| Save schedule | draft "30 7 * * 1-5"; `jobs.setField` → `.ok(view with new schedule and next_runs)` | exactly one `jobs.setField` with those params; draft removed; the job's `nextRuns` equal the returned ones |
| Save refused | `jobs.setField` → `bad-cron.json` | draft kept with the fixture's message; the job view unchanged |
| Ad-hoc schedule refused | `jobs.setField` → `ad-hoc-schedule.json` | the `not_allowed` message under the field |
| Budget not a number | `edit(reviews.budget_usd, "abc")`, then `save` | `.refused(enterDollars)`; zero requests |
| Choice | `choose(.mode(.reviews, .live))`; `jobs.setField` → `.ok(view with mode live)` | params `{job: "reviews", field: "mode", value: "live"}`; the view's mode is `.live`; no choice error |
| Choice fails | `jobs.setField` → `.error(not_allowed, …)` | `choiceErrors` set; the view's mode unchanged; key no longer pending |
| Refresh keeps typing | draft "0 9 * * *", then `refresh()` | `text(for:)` still "0 9 * * *" |
| Cancelled refresh | loaded, then a refresh cancelled | still `.loaded` |
| Unreachable | no server | `jobs` `.unreachable` |
| Edit Prompt | recording opener | `openInEditor` got `URL(fileURLWithPath: job.jobFile)` |
| Opener failure | opener throws "x is missing." | `openError` "x is missing." |
| Clear | drafts and errors present, `clearDrafts()` | all empty; a pending check never lands |

### `EngineSettingsModel`

| Case | Setup | Expected |
|---|---|---|
| Loads | `settings.get` → `defaults.json` | Mac limit 2, three repos |
| Mac limit | `edit(.runLimitMac, "3")`, `save`; `settings.set` → `.ok(settings with mac 3)` | params `{field: "run_limit_mac", value: 3}`; settings show 3; draft removed |
| Missing checkout | `settings.set` → `missing-checkout.json` | `.refused(<fixture message>)`; `checkoutChanged` not called |
| Checkout saved | `settings.set` → `.ok(...)` for `checkoutPath` | `checkoutChanged` awaited once |
| No check request | `edit(.runLimitMac, "2")` | zero requests until `save` |
| No Bartleby field | `EngineSettingField.allCases` | `[.runLimitMac, .checkoutPath]` |
| Broken settings file | `settings.get` → `.error(engine_error, "settings.json is invalid at /run_limits: …")` | `.failed` with that message |

### `SettingsModel`

| Case | Expected |
|---|---|
| Idle while closed | ticks with `isActive` false → zero requests |
| Activate refreshes | `activate()` → one tick; one `jobs.list` and one `settings.get` |
| Ticks while open | each sleeper release → one more of each |
| Deactivate clears | drafts in both models, `deactivate()` → both empty; later ticks send nothing |
| Checkout reloads jobs | saving `checkoutPath` → one extra `jobs.list` |

### `WorkspaceJobFolderOpener`
Only the existence checks are tested, against a temp folder. `NSWorkspace` is not called in tests.

| Case | Expected |
|---|---|
| Missing file | throws "<path> is missing." |
| Folder passed as file | a directory to `openInEditor` → throws "<path> is missing." |
| Missing folder | throws "<path> is missing." |

### Key scenario: Mike changes the Reviews schedule (04 AC-7, app side)
Setup: router with `jobs.list` → `all-jobs.json`. `jobs.checkField` answers three times for "30 7 * * 1-5". `jobs.setField` answers a `reviews` view with that schedule and `next_runs[0]` "2026-12-14T15:30:00.000Z".
Action: `activate()`, `edit(reviews.schedule, "30 7 * * 1-5")`, then `save`.
Expected:
- The requests in order are `jobs.list`, `settings.get`, `jobs.checkField` and `jobs.setField`, with identical change params.
- After the save, `text(for:)` is "30 7 * * 1-5", there is no draft, and the next-run lines begin with the local form of 07:30 Pacific.
- The engine applying it at the next cycle is FRI-13's key scenario.

## Notes
- Commit/MR title: `feat(app): add the Settings window for jobs, the Mac run limit and checkout path`. All of it is new app code.
- Text fields are checked as Mike types, after a 400 ms pause, and saved on Return or Save. Pickers save at once. This gives 06 FR-14's reason before the write, and keeps the next-runs preview live.
- No existing mechanism covers loading, error or empty states for a Settings form. `SettingsStateView` maps FRI-23's `Loadable` the same way FRI-24a's `TabStateView` does. It is separate because `TabContent` is tied to `MainTab` and its empty-list messages. The Critic can confirm this.
- No secret is involved.

## Cross-plan notes
- FRI-23 (followed): fills `SettingsRoot` with the five methods it named. `SettingsRoot` now takes a `SettingsModel`, and `FridayApp` builds it from the shared `EngineClient` and `RefreshLoop`.
- FRI-4 (honored): `ad-hoc`'s defaults (`opus`, $5, `dry-run`) are shown exactly as the engine reports them. The app holds no default values.
- FRI-13 (followed): `settings` can be null, and `editable_fields` stays full so Mike can repair a broken field. Refusal messages are shown unchanged.
- FRI-17 (honored): the Engine tab shows the fixed line "Bartleby: one task at a time", with no editable Bartleby limit (D-38).
- FRI-24a and FRI-25 (reused, not changed): `MainWindowText.engineNotRunning` and `.startEngine`, `StartEngineAction`, and FRI-25's `controls.tap(.startEngine)`, which is now also passed to the `Settings` scene.
- FRI-24b (not reused): `URLOpening` reveals files in Finder. Settings needs to open the file in an editor and to open the folder, so it has its own `JobFolderOpening`.
- Test support: adds `FixtureRouter` beside FRI-23's `FakeEngineServer`. It does not change it.
- Ask: to FRI-29: in the manual app runbook, open Settings with Command-comma, change Reviews' model, and confirm that `git diff jobs/reviews/job.md` shows one line. Then use Edit Prompt… and Show Job Folder once each.

## Code Comment Guidelines
Avoid comments in code. Details around why code was written or what it does belong in the git commit, not in the source files. Comments which are absolutely vital (security warnings, "do not edit" notes, a `gitleaks:allow` suppression marker on a fixture value) may be included in the source files. So-called 'step comments', i.e. '// initialize connection', '// provide user name', etc. should never be placed in source files. Never reference a spec, plan, or decision-record ID in a code comment, such as '// per AC-3' or '// see D-10'. The ID means nothing to a reader without that document open, and that context belongs in the plan or the git commit, not the source file. This rule applies equally to test names and descriptions (`@Test("...")`, `@Suite("...")`). Name the behavior under test, never the criterion or plan ID.

## Revision 2026-12-13
- Directive 5 (Review #3 part 3): FRI-26's dependency on FRI-25 is declared. "Blocked by" is now FRI-23, FRI-25 (and through it FRI-24a); the "Soft order" bullet is gone. The matching catalog change is outside this plan.
- D-38 (handed on by the part 1 revision): Bartleby runs one task at a time with no editable limit. Removed `runLimitBartleby` from `EngineSettingField` and its row; the Engine tab shows the fixed text "Bartleby: one task at a time". Dropped the carried open question about the limit. Test rows updated for FRI-2's revised `defaults.json` (Mac limit only), and one row added.
- Iteration 2: the Engine tab row now references `SettingsText.bartlebyOneAtATime`, where the constant is declared (was `JobDisplay`).
