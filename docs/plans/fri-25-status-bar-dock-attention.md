# Implementation Plan: FRI-25 — Status bar, engine controls and Dock attention

## Executive Summary
This plan adds a bar at the top of Friday's main window. The bar shows whether the engine is running, paused, stopped, paused for usage until a time, or not reachable. It has the Pause, Resume and Stop buttons, and Start Engine when the engine is down. Stop asks first, because it ends running agents. The plan also puts the number of items that need Mike on the Dock icon, and bounces the icon once and plays one sound when a new item arrives. An item never does this twice. The app keeps running when its window is closed, so the badge stays current.

## Spec Context
04 FR-10 and FR-11 define the status bar and its controls, which act through the engine's 02 FR-15 controls and show 02 FR-17's usage pause. 04 FR-12 to FR-14 define the Dock badge, the once-per-item bounce and sound, and "no other notifications". The engine decides the state and which controls apply (FRI-12, FRI-13). The app only shows them, sends them, and runs FRI-15's `start` command.

Catalog item: FRI-25 — Status bar, engine controls and Dock attention
Specification section: 04 FR-10 to FR-14, 04 NFR; 02 FR-15, FR-17; 01 DO-NOT-7
Acceptance criteria addressed: 04 AC-5 — Engine controls (automated, 04 AT-5); 04 AC-4 — Badge, bounce, and sound once (the logic is tested here; Mike's manual 04 AT-4 run is FRI-29's)

Constraints observed:
- 01 DO-NOT-7, 04 DO-NOT-1 (no menu bar item): the status bar is a SwiftUI view inside the main window. No `MenuBarExtra`, `NSStatusBar` or `NSStatusItem` is used, and FRI-23's source guard keeps checking. Type names avoid the substring `NSStatusBar` (`EngineStatusBar`, `StatusBarContent`).
- 04 DO-NOT-2 (no task rules in the app): buttons come only from `EngineStatus.controls`, in the engine's order. The state text comes from `EngineStatus.state`. The badge counts the rows of `tasks.needsMe` as sent. "New item" means a handle the app has not signalled before. That is display bookkeeping, not a status rule.
- 04 FR-14: the only attention signals are the badge, `requestUserAttention(.informationalRequest)` (one bounce) and one `NSSound`. No `UserNotifications`. A source guard checks the bounce call.
- 01 DO-NOT-4, DO-NOT-5, DO-NOT-6: the app starts no agent and holds no credential. Start Engine runs only the command named in FRI-15's install record, with `start`.
- 01 DO-NOT-8: nothing is installed. The seen-item list lives in the app's own `UserDefaults`.
- 02 FR-3: no handle is ever shown. Stored handles are never turned into view text.

## Dependencies
- Blocked by: FRI-24a. Uses `MainWindowModel` (`needsMe`, `refresh`), `NeedsMeFeed.state`, `MainWindowView` (its `VStack`), `StartEngineAction` and the `startEngine` environment value, `MainWindowText.engineNotRunning`, `MainWindowText.startEngine`.
- Uses FRI-23: `EngineClient`, `Api.engineStatus`, `enginePause`, `engineResume`, `engineStop`, `EngineStatus`, `EngineState`, `EngineControl`, `Timestamp`, `Loadable` (`capture`), `RefreshLoop.refreshNow`, `EngineFeed.status`, `EnginePaths`, `FakeEngineServer.fixtureReplay`, the source guard.
- Uses FRI-2 fixtures: `engine.status/running.json`, `engine.status/paused-usage.json`, `engine.status/stopped.json`, `engine.pause/ok.json`, `engine.resume/ok.json`, `engine.stop/ok.json`.
- Uses FRI-15: `install.json` under the engine's app support folder (`InstallRecord.version`, `.command`), and `friday start` (exit 0 on success, non-zero with a stderr line otherwise).
- Uses FRI-12 behavior: `engine.stop` waits up to `STOP_WAIT_MS = 15_000` for agents to end before it answers.
- Blocks: FRI-29.
- POC reference: none. The POC's attention signal was `notify.ts` and its SwiftBar plugin, both dropped (codebase summary section 4).

## File Changes

### New Files (`app/Sources/FridayKit/`)
- `Status/StatusText.swift` — every user-facing string of this item.
- `Status/StatusBarContent.swift` — maps `Loadable<EngineStatus>` to the bar's text and buttons.
- `Status/EngineControlsModel.swift` — performs controls and Start Engine, holds the busy flag, the Stop confirmation and the error.
- `Status/EngineStarter.swift` — `EngineStarting`, `InstallRecord`, `EngineStarter`.
- `Attention/DockSignaling.swift` — `DockSignaling`, `AppKitDock`.
- `Attention/SeenItemStore.swift` — `SeenItemStore`, `UserDefaultsSeenItemStore`.
- `Attention/AttentionController.swift` — badge, bounce and sound decisions.
- `App/FridayAppDelegate.swift` — keeps the app running with no window.

### New Files (other)
- `app/Sources/Friday/EngineStatusBar.swift` — the bar view and the Stop confirmation.
- `app/Tests/FridayKitTests/StatusBarContentTests.swift`, `EngineControlsModelTests.swift`, `EngineStarterTests.swift`, `AttentionControllerTests.swift`, `FridayAppDelegateTests.swift`.

### Modified Files
- `app/Sources/FridayKit/Client/EnginePaths.swift` — adds `installRecordPath(environment:home:)`, sharing the root rule.
- `app/Sources/FridayKit/Contract/Methods.swift` — `Api.engineStop` gets `stopTimeout` (25 s).
- `app/Sources/Friday/FridayApp.swift` — app delegate adaptor, controls model, attention controller, `startEngine` environment value.
- `app/Sources/Friday/MainWindowView.swift` — takes `status` and `controls`, puts `EngineStatusBar` above the `TabView`.
- `app/Tests/FridayKitTests/EnginePathsTests.swift`, `SourceGuardTests.swift` — new cases.

## Implementation Details

### Text (`StatusText.swift`)

```swift
public enum StatusText {
    public static let running = "Friday's engine is running"
    public static let paused = "Friday's engine is paused"
    public static let stopped = "Friday's engine is stopped"
    public static let pausedUsagePrefix = "Paused for usage until"
    public static let pausedUsageNoTime = "Paused for usage (the engine sent no end time)"
    public static let connecting = "Connecting to Friday's engine…"
    public static let pause = "Pause", resume = "Resume", stop = "Stop", retry = "Retry"
    public static let stopTitle = "Stop Friday's engine?"
    public static let stopMessage = "Stopping ends every running agent. Their tasks go to Friday Needs Me."
    public static let stopConfirm = "Stop", cancel = "Cancel"
    public static let controlUnreachable = "Friday could not reach the engine."
    public static let notInstalled = "Friday's engine is not installed. Run npm run service:install in the engine folder of the Friday checkout."
}
```
The unreachable text and the Start Engine label reuse `MainWindowText.engineNotRunning` and `.startEngine`, so the tab and the bar say the same thing.

### Bar content (`StatusBarContent.swift`)

```swift
public enum StatusIndicator: Equatable, Sendable { case running, paused, stopped, pausedUsage, unreachable, connecting, failed }
public enum StatusButton: Equatable, Sendable { case control(EngineControl), startEngine, retry }

public struct StatusBarContent: Equatable, Sendable {
    public let indicator: StatusIndicator
    public let text: String
    public let buttons: [StatusButton]
    public static func make(_ status: Loadable<EngineStatus>, now: Date = .now,
                            timeZone: TimeZone = .current, locale: Locale = .current) -> StatusBarContent
    public static func label(_ button: StatusButton) -> String
}
```
- `.loaded(s)`: indicator and text from `s.state` (`running`, `paused`, `stopped` use the fixed strings). Buttons are `s.controls.map(StatusButton.control)`, in the engine's order.
- `paused_usage` with `usagePausedUntil = t`: `"Paused for usage until <time>"` (02 FR-17's wording). `<time>` is `t.date` with `.dateTime.hour().minute()` when `t` is on the same local day as `now`, else `Date.FormatStyle(date: .abbreviated, time: .shortened)`, both with `timeZone` and `locale`. A usage reset can be days away, so the date matters then.
- `paused_usage` with no time: `pausedUsageNoTime`. This is off-contract (FRI-12 always sends it), so the text says so rather than hiding it.
- `.unreachable` → `.unreachable`, `MainWindowText.engineNotRunning`, `[.startEngine]` (04 FR-11).
- `.loading` → `.connecting`, `connecting`, no buttons.
- `.failed(m)` → `.failed`, `m` unchanged, `[.retry]`.
- `label`: Pause, Resume, Stop, Start Engine, Retry.

### Controls model (`EngineControlsModel.swift`)

```swift
public enum ControlActivity: Equatable, Sendable { case control(EngineControl), starting }

@MainActor @Observable
public final class EngineControlsModel {
    public typealias Perform = @Sendable (EngineControl) async throws -> EngineStatus
    public private(set) var activity: ControlActivity?
    public private(set) var error: String?
    public var confirmingStop = false
    public init(perform: @escaping Perform, starter: any EngineStarting, refresh: RefreshLoop)
    public convenience init(client: EngineClient, refresh: RefreshLoop)   // EngineStarter.live()
    public func tap(_ button: StatusButton)
    public func confirmStop() async
    public func cancelStop()
    public func run(_ control: EngineControl) async
    public func startEngine() async
}
```
- The convenience `perform` maps `.pause`, `.resume`, `.stop` to `client.call(Api.enginePause | engineResume | engineStop, EmptyParams())`.
- `tap`: does nothing while `activity != nil`. `.control(.stop)` sets `confirmingStop = true` and sends nothing (04 FR-11). `.control(c)` starts `Task { await run(c) }`. `.startEngine` starts `Task { await startEngine() }`. `.retry` calls `refresh.refreshNow()`.
- `confirmStop()`: `confirmingStop = false`, then `await run(.stop)`. `cancelStop()` only clears the flag.
- `run(c)`: returns if busy. Sets `activity = .control(c)`, `error = nil`. `let r = await Loadable.capture { try await perform(c) }`. `.failed(m)` → `error = m` (an engine refusal such as "The engine is stopped. Resume it first." shows as given). `.unreachable` → `error = StatusText.controlUnreachable`. `.loaded` and `.loading` set no error. Then `activity = nil` and `refresh.refreshNow()` in every case, so the bar shows the engine's new state within one read (04 NFR).
- `startEngine()`: returns if busy. `activity = .starting`, `error = nil`. `do { try await starter.start() } catch let e as EngineStartError { error = e.message }`. Then `activity = nil`, `refresh.refreshNow()`. No other error type can come out of `start()`.
- The view disables every button while `activity != nil` and shows a small `ProgressView` beside the text.

### Start Engine (`EngineStarter.swift`)

```swift
public struct EngineStartError: Error, Equatable, Sendable { public let message: String }
public protocol EngineStarting: Sendable { func start() async throws }

public struct InstallRecord: Decodable, Equatable, Sendable { public let version: Int; public let command: String }

public struct EngineStarter: EngineStarting {
    public typealias Runner = @Sendable (_ executable: URL, _ arguments: [String], _ environment: [String: String],
                                         _ timeout: Duration) async throws -> (status: Int32, stderr: String)
    public static let timeout: Duration = .seconds(45)
    public init(recordPath: String, environment: [String: String], home: URL, runner: @escaping Runner = EngineStarter.runProcess)
    public static func live() -> EngineStarter
    public static let runProcess: Runner
    public func readRecord() throws -> InstallRecord
    public func childEnvironment() -> [String: String]
    public func start() async throws
}
```
- `live()` uses `EnginePaths.installRecordPath()`, the process environment and the home folder. If the path throws, `start()` throws `EngineStartError(<the path error's description>)`.
- `readRecord()`, each failure an `EngineStartError`:
  - No file → `StatusText.notInstalled`.
  - Unreadable or not valid JSON for `InstallRecord` (snake-case decoder from `ContractCoding`; other keys ignored) → "Friday could not read <path>: <reason>. Run friday install again."
  - `version != 1` → "<path> has version <n>; this app reads version 1. Run friday install again."
  - `command` not absolute, or not executable (`FileManager.isExecutableFile`) → "The engine command <command> named in <path> is missing. Run friday install again."
- `childEnvironment()`: exactly `HOME` (from `home`), `PATH = /usr/bin:/bin:/usr/sbin:/sbin`, and `FRIDAY_ROOT` when the app's own environment has it set and non-empty, so the started engine and the app use the same socket. Nothing else passes. FRI-15's launcher forwards every call to the POC when `FRIDAY_PROCESS` is set, so inheriting the environment could start the wrong program. The launcher runs Node by absolute path, so the short `PATH` is enough.
- `start()`: `runner(URL(fileURLWithPath: record.command), ["start"], childEnvironment(), timeout)`. Status 0 → return. Non-zero → `EngineStartError(stderr trimmed)`, or "The engine did not start (exit <n>)." when stderr is empty. FRI-15 keeps the launchd logic, so the app never calls `launchctl` itself.
- `runProcess`: a `Process` with stdin `/dev/null`, stdout discarded, stderr captured, awaited through `terminationHandler` in a checked continuation, as FRI-24b's `TerminalLauncher.runProcess`. A launch failure throws `EngineStartError("Friday could not run <path>: <description>")`. After `timeout` with no exit, it calls `terminate()` and throws `EngineStartError("The engine did not start within 45 s. See ~/Library/Logs/Friday/engine.stderr.log.")`. 45 s covers FRI-15's 20-second wait plus `bootstrap`.

### Install record path (`EnginePaths.swift` addition)

```swift
public static func installRecordPath(environment: [String: String] = ProcessInfo.processInfo.environment,
                                     home: URL = FileManager.default.homeDirectoryForCurrentUser) throws -> String
```
The same root rule as `socketPath` (FRI-1's `appSupportDir()`): `$FRIDAY_ROOT/app-support/install.json`, else `<home>/Library/Application Support/Friday/install.json`, with the same `relativeRoot` and `rootInsidePocFolder` errors. No length limit applies. Both functions call one private `supportDirectory(environment:home:)`, so the rule exists once.

### Stop timeout (`Methods.swift` change)
`Api.engineStop` uses `public static let stopTimeout: Duration = .seconds(25)`. FRI-12's Stop waits up to 15 s for agents to end before it answers. With FRI-23's 10-second write timeout, a Stop that worked would show as "could not reach the engine".

### Dock (`DockSignaling.swift`)

```swift
@MainActor public protocol DockSignaling: AnyObject {
    func setBadge(_ count: Int?)
    func bounceOnce()
    func playSound()
}

@MainActor public final class AppKitDock: DockSignaling {
    public static let soundName = "Glass"
    public init()
}
```
- `setBadge`: `NSApp.dockTile.badgeLabel = count.map(String.init)`. Nil clears it (04 FR-12).
- `bounceOnce`: `NSApp.requestUserAttention(.informationalRequest)`, which bounces once. `.criticalRequest` would bounce until Mike switches to the app, so it is never used. macOS does not bounce an app that is already frontmost. The sound still plays, so Mike still hears the new item.
- `playSound`: `NSSound(named: NSSound.Name(soundName))?.play()`. When the system sound is missing, `NSSound.beep()`. This quiet fallback is allowed, for these reasons:
  - The signal still reaches Mike, as the standard alert sound.
  - `Glass` ships with macOS, so a missing sound means a changed system, not a Friday bug.
  - It is logged at `.error` (`os.Logger`, subsystem `com.gravitycar.friday`, category `attention`), so it is visible.

### Seen items (`SeenItemStore.swift`)

```swift
@MainActor public protocol SeenItemStore: AnyObject {
    func load() -> [String]
    func save(_ handles: [String])
}
@MainActor public final class UserDefaultsSeenItemStore: SeenItemStore {
    public static let key = "attention.signalledHandles"
    public init(defaults: UserDefaults = .standard)
}
```
Handles are stored as their raw strings, oldest first, under the app's bundle id. They are never displayed. A stored value that is not a `[String]` is replaced with `[]` and logged at `.error`. That quiet reset is allowed, for these reasons:
  - The value is the app's own bookkeeping, never Mike's data.
  - The worst result is one extra bounce for items already in the list.
  - Refusing to start the Dock signals over it would hide new items, which is worse.

### Attention (`AttentionController.swift`)

```swift
@MainActor
public final class AttentionController {
    public static let maxRemembered = 5000
    public private(set) var badgeCount: Int?
    public init(dock: any DockSignaling, store: any SeenItemStore)
    public func update(_ state: Loadable<[TaskRow]>)
    public func observe(_ feed: NeedsMeFeed)
}
```
- `init` loads the store into an ordered list plus a `Set<TaskHandle>`.
- `update(.loaded(rows))`:
  1. `count = rows.count`. Badge is `nil` when 0, else `count`. Call `dock.setBadge` only when it changed.
  2. `fresh = rows.map(\.handle).filter { !seen.contains($0) }`.
  3. If `fresh` is not empty: `dock.bounceOnce()` and `dock.playSound()` exactly once, however many items are fresh (04 FR-13). Append them to the list, drop the oldest beyond `maxRemembered`, and `store.save`.
- `update` with `.loading`, `.unreachable` or `.failed`: nothing changes. The badge keeps the last count Mike saw. The status bar and tabs already say the engine is not reachable, and clearing the badge would wrongly say nothing needs him.
- A handle stays remembered after its item leaves the list. If the same task enters again, it does not bounce again (04 FR-13 "never a second time").
- The list is persisted, so a relaunch does not repeat signals. Items that arrived while the app was closed are new to Mike, and give one bounce and one sound at the first load.
- The cap of 5000 keeps `UserDefaults` small. A task falls out only after 5000 newer items, and it would also have to re-enter Needs Me to bounce again.
- `observe(feed)`: `withObservationTracking { update(feed.state) } onChange: { Task { @MainActor [weak self] in self?.observe(feed) } }`. This follows the feed without any view, so it keeps working with the window closed. `update` is idempotent for an unchanged list, so a repeat notification is harmless.

### App delegate (`FridayAppDelegate.swift`)

```swift
@MainActor public final class FridayAppDelegate: NSObject, NSApplicationDelegate {
    public func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
}
```
FRI-23's ask. The badge and bounce need the app running when the window is closed. A Dock click brings the `Window` scene back through SwiftUI's default reopen.

### Views and wiring (`app/Sources/Friday/`)

`FridayApp.swift` changes:

```swift
@NSApplicationDelegateAdaptor(FridayAppDelegate.self) private var appDelegate
@State private var controls: EngineControlsModel
private let attention: AttentionController
// init, after FRI-24a's setup: controls = EngineControlsModel(client: client, refresh: refresh)
//   attention = AttentionController(dock: AppKitDock(), store: UserDefaultsSeenItemStore())
//   attention.observe(main.needsMe)
Window("Friday", id: "main") {
    MainWindowView(model: main, status: feed, controls: controls)
        .environment(\.startEngine, StartEngineAction { controls.tap(.startEngine) })
}
```

`MainWindowView(model:status:controls:)`: the `VStack(spacing: 0)` gets `EngineStatusBar(status: status, controls: controls)` and a `Divider()` above the existing `TabView`.

`EngineStatusBar`: an `HStack` with padding, built from `StatusBarContent.make(status.status)`:
- A `Circle` 8 pt filled green (running), yellow (paused, paused for usage), gray (stopped, connecting) or red (unreachable, failed), with `.accessibilityHidden(true)`.
- `Text(content.text)`, with `.accessibilityAddTraits(.updatesFrequently)`.
- A `ProgressView().controlSize(.small)` when `controls.activity != nil` or the indicator is `.connecting`.
- `Spacer()`, then one `Button(StatusBarContent.label(b)) { controls.tap(b) }` per button, `.disabled(controls.activity != nil)`.
- When `controls.error` is set, a second line `Text(error).foregroundStyle(.red).font(.caption).textSelection(.enabled)`.
- `.confirmationDialog(StatusText.stopTitle, isPresented: $controls.confirmingStop)` with `Button(StatusText.stopConfirm, role: .destructive) { Task { await controls.confirmStop() } }` and `Button(StatusText.cancel, role: .cancel) { controls.cancelStop() }`, message `StatusText.stopMessage`.
Only standard controls are used, so keyboard and VoiceOver work (04 NFR).

## Error Handling
- A control refused by the engine (`not_allowed`, for example Pause while stopped) → the engine's message under the bar; the state refreshes.
- The engine unreachable during a control → "Friday could not reach the engine."; the bar then shows "not running" with Start Engine.
- No install record, a bad record, or a missing command → the matching `EngineStartError` message under the bar.
- `friday start` exits non-zero → its stderr under the bar. It does not exit within 45 s → it is terminated and the timeout message names the log.
- An off-contract engine answer → `Loadable.failed`, shown with Retry.
- A missing system sound or a corrupt seen list → quiet fallbacks with the reasons above, both logged.

## Unit Test Specifications
Swift Testing through `app/scripts/check.sh`, `@MainActor` where models are touched. Engine calls use a real `EngineClient` on `FakeEngineServer.fixtureReplay` (04 AT-5's fake engine). `RefreshLoop` uses FRI-23's test-controlled sleeper. Dock, store and starter are recording fakes.

### `StatusBarContent`
| Case | Input | Expected |
|---|---|---|
| Running | fixture `engine.status/running` | `.running`, running text, buttons `[.control(.pause), .control(.stop)]` |
| Stopped | fixture `engine.status/stopped` | `.stopped`, buttons `[.control(.resume)]` |
| Paused | built status, state `paused`, controls `resume`, `stop` | `.paused`, buttons in that order |
| Usage pause today | fixture `paused-usage`, `now` same day, UTC, `en_US_POSIX` | text starts "Paused for usage until" and holds the time, no year |
| Usage pause later day | `now` two days earlier | text holds the abbreviated date |
| Usage pause, no time | built status with nil time | `pausedUsageNoTime` |
| Not reachable | `.unreachable` | "Friday's engine is not running", `[.startEngine]` |
| Connecting | `.loading` | no buttons |
| Failed | `.failed("x")` | text "x", `[.retry]` |
| Order follows engine | controls `[stop, pause]` | buttons `[stop, pause]` |

### `EngineControlsModel` (04 AT-5)
| Case | Action | Expected |
|---|---|---|
| Pause sends its request | `run(.pause)` | server recorded `engine.pause` with params `{}`; no error; one extra refresh tick |
| Resume sends its request | `run(.resume)` | `engine.resume` recorded |
| Stop asks first | `tap(.control(.stop))` | `confirmingStop` true, no request |
| Stop confirmed | then `confirmStop()` | `engine.stop` recorded, `confirmingStop` false |
| Stop cancelled | `tap(.control(.stop))`, `cancelStop()` | no request |
| Refusal shown | scripted reply `not_allowed` "The engine is stopped. Resume it first." | `error` equals that text, refresh still runs |
| Unreachable | no server | `error == controlUnreachable` |
| Busy blocks a second control | perform held, `tap(.control(.pause))` twice | one request |
| Start Engine | `tap(.startEngine)` with a fake starter | starter called once, `activity` is `.starting` while held, refresh after |
| Start fails | fake throws `EngineStartError("boom")` | `error == "boom"` |
| Retry | `tap(.retry)` | one extra refresh tick, no request |
| Error cleared | failed control, then a successful one | `error` nil |

### `EngineStarter`
| Case | Setup | Expected |
|---|---|---|
| Runs start | record `{"version":1,"command":<temp executable>, …extra keys}` | runner got that path, `["start"]` |
| Child environment | app env has `FRIDAY_PROCESS`, `FRIDAY_ROOT=/tmp/fr`, `SECRET` | runner env keys are exactly `HOME`, `PATH`, `FRIDAY_ROOT` |
| No root override | app env without `FRIDAY_ROOT` | keys `HOME`, `PATH` |
| Not installed | no file | message `notInstalled` |
| Bad JSON | `"{"` | message names the path and "Run friday install again" |
| Wrong version | version 2 | message names version 2 |
| Relative command | `"command":"friday"` | missing-command message |
| Not executable | file mode 0644 | missing-command message |
| Non-zero exit | runner returns 1, stderr "Friday's engine is not installed. …\n" | message is the trimmed stderr |
| Silent failure | status 3, empty stderr | "The engine did not start (exit 3)." |
| Timeout | `runProcess` on a script that sleeps, timeout 200 ms | timeout message; the child is gone |

### `EnginePaths.installRecordPath`
| Case | Expected |
|---|---|
| Default | `/Users/x/Library/Application Support/Friday/install.json` |
| Override | `FRIDAY_ROOT=/tmp/fr` → `/tmp/fr/app-support/install.json` |
| Relative override | throws `relativeRoot` |
| Same folder as socket | for both env cases, `installRecordPath` and `socketPath` share their parent folder |

### `AttentionController` (04 AC-4 logic)
| Case | Steps | Expected |
|---|---|---|
| First items | load rows A, B | badge 2, one bounce, one sound |
| Same list again | load A, B twice | still one bounce, one sound in total |
| One new item | A, B, then A, B, C | badge 3, two bounces in total |
| Several at once | empty, then A, B, C | one bounce, one sound |
| Item returns | A, then empty, then A | badge 1, nil, 1; one bounce in total |
| Empty list | load `[]` | badge nil, no bounce |
| Not reachable keeps badge | A, B, then `.unreachable`, then `.failed("x")` | badge stays 2, `setBadge` called once |
| Relaunch remembers | A with store S, new controller on S, load A | no bounce from the second controller |
| Arrived while closed | A with store S, new controller on S, load A, D | one bounce |
| Cap | store with 5000 handles, load one new | stored count 5000, oldest dropped |
| Corrupt store | `UserDefaults` value is a number | `load()` returns `[]` |
| Follows the feed | `observe(feed)`, feed refreshes from `three-items` fixture | one bounce, badge equals the fixture's row count |
| Handles never shown | for every fixture row, no `StatusText` string contains `tk_` | holds |

### `FridayAppDelegate`
| Case | Expected |
|---|---|
| Window closed | `applicationShouldTerminateAfterLastWindowClosed` returns false |

### Source guard additions
| Case | Expected |
|---|---|
| One gentle bounce | `requestUserAttention` appears only in `DockSignaling.swift`, and `criticalRequest` appears nowhere under `app/Sources/` |
| No digits in fixed text | no `StatusText` string contains a digit |
| Bar inside the window | `MainWindowView.swift` contains `EngineStatusBar(` |

### Key scenario: Mike stops the engine while an agent runs
Setup: scripted server answering `engine.status` with `running.json`, and `engine.stop` after a 12-second delay with `stop/ok.json`.
Action: `tap(.control(.stop))`, then `confirmStop()`.
Expected: one `engine.stop` request, no timeout error (the 25-second stop timeout covers the engine's 15-second wait), `activity` nil afterwards, and a refresh tick follows.

## Notes
- Commit/MR title: `feat(app): add the engine status bar, controls and Dock attention`.
- Build check: `app/scripts/check.sh`, then `app/scripts/install-app.sh --no-install`.
- State handling reuses FRI-23's `Loadable`, `RefreshLoop` and `EngineFeed`, and FRI-24a's `NeedsMeFeed`. No new loading or error mechanism is added. `StatusBarContent` only maps those states to the bar.
- The badge uses the Needs Me list, not `EngineStatus.needs_me_count`, so the badge always matches the tab Mike sees.
- `requestUserAttention` does not bounce a frontmost app. Mike's 04 AT-4 run must seed items while another app is in front.
- No secret is involved.

## Cross-plan notes
- FRI-23 (followed): engine state comes from `EngineFeed.status`. The app keeps running when its window closes, through `FridayAppDelegate`.
- FRI-23 (extended): `EnginePaths` gains `installRecordPath`, sharing the root rule with `socketPath`. `Api.engineStop` gets a 25-second `stopTimeout` in place of the 10-second write timeout, because FRI-12's Stop can take up to 15 seconds to answer.
- FRI-24a (followed): `startEngine` is set on `MainWindowView`, so the tabs' Start Engine runs the same action as the bar. The bar sits above the `TabView`. New items are detected from `model.needsMe.state` handles, and no handle is shown.
- FRI-24a (extended): `MainWindowView` gains the `status` and `controls` parameters.
- FRI-15 (followed): Start Engine runs `<command> start`, with `command` from `install.json`, and shows stderr on a non-zero exit. The app never calls `launchctl`.
- FRI-12 and FRI-13 (followed): buttons are the engine's `controls`. A refused control shows the engine's message.
- Ask: to FRI-29: in the 04 AT-4 runbook, put another app in front, seed two items in one cycle (one bounce, one sound), then one more (one more bounce), then Dismiss one item (the badge drops, with no bounce), and check the badge each time. Also: close the window and check that a new item still bounces and the badge updates, then click the Dock icon and check that the window returns. For Start Engine, `launchctl bootout` the service and use the bar's Start Engine.

## Code Comment Guidelines
Avoid comments in code. Details around why code was written or what it does belong in the git commit, not in the source files. Comments which are absolutely vital (security warnings, "do not edit" notes, a `gitleaks:allow` suppression marker on a fixture value) may be included in the source files. So-called 'step comments', i.e. '// initialize connection', '// provide user name', etc. should never be placed in source files. Never reference a spec, plan, or decision-record ID in a code comment, such as '// per AC-3' or '// see D-10'. The ID means nothing to a reader without that document open, and that context belongs in the plan or the git commit, not the source file. This rule applies equally to test names and descriptions (`@Test("...")`, `@Suite("...")`). Name the behavior under test, never the criterion or plan ID.
