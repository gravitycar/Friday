# Implementation Plan: FRI-23 — App scaffold, build command and engine client

## Executive Summary
This plan creates the Friday Mac app's code package. It also adds the one command that builds the app, packs it as `Friday.app`, signs it for Mike's Mac and copies it into `~/Applications`. That command needs no Xcode and no admin password. The app gets a small client that talks to the engine over its local socket. The client is tested against the same example files the engine is tested against, so the two sides cannot drift apart. A refresh loop asks the engine for news every 2 seconds, so the window shows an engine change within 5 seconds. The window itself only shows the engine's state for now. The lists, details, status bar and Settings come in FRI-24a to FRI-26.

## Spec Context
04 FR-21 and D-1 say one command builds the app with Swift Package Manager, makes `Friday.app`, signs it ad hoc and installs it in `~/Applications`, with no Xcode project and no admin rights (01 Architectural Constraints). The 04 NFR asks the app to reflect an engine change within 5 seconds. 01 Architecture and 04 Executive Summary say the app holds no business rules and only reads from and sends to the engine. This item builds the package, the build command, the Swift side of FRI-2's contract and the refresh mechanism that every later app item uses.

Catalog item: FRI-23 — App scaffold, build command and engine client
Specification section: 04 FR-21, 04 Non-Functional Requirements, 04 DO-NOT-1, DO-NOT-2; 01 Architecture, Architectural Constraints, DO-NOT-7; D-1
Acceptance criteria addressed: 04 AC-8 — Builds without Xcode or admin (the build command and its self-checks; Mike's manual AT-8 run is in FRI-29's runbook)

Constraints observed:
- 01 DO-NOT-7, 04 DO-NOT-1 (no menu bar item): the app declares one `Window` scene and one `Settings` scene. There is no `MenuBarExtra` and no `NSStatusItem`. A source-guard test fails if either name, or a notification API (04 FR-14), appears under `app/Sources/`.
- 04 DO-NOT-2 (no task rules in the app): the client decodes and returns results exactly as the engine sends them. It does not filter, sort or derive anything. `Loadable` maps only transport outcomes (not reachable, failed, loaded) and never looks at task data.
- 01 DO-NOT-1, DO-NOT-2, DO-NOT-3: the app calls only the 16 engine methods. It has no GitLab code. `tasks.approve` approves a Friday task, not an MR.
- 01 DO-NOT-4, DO-NOT-5: the app starts no agent and holds no credential.
- 01 DO-NOT-6: no token or secret exists in the app, its plist or its tests. Fixtures are FRI-2's placeholder data.
- 01 DO-NOT-8: the build command writes only `~/Applications/Friday.app` and the package's `.build/` folder. It installs no hook, plugin or setting.
- 01 Architectural Constraints: no `sudo`. The build command refuses to run as root.

## Dependencies
- **Blocked by**: FRI-2. Uses `contract/friday-api.schema.json` (reads `definitions.MethodName.enum`) and `contract/fixtures/`, with FRI-13's extension (`ActionRecord.detail`, nullable `JobView.settings`, `jobs.list/no-good-version.json`). Socket location follows FRI-2's `apiSocketPath()` and FRI-1's `FRIDAY_ROOT` rule.
- **Blocks**: FRI-24a, FRI-26, and through them FRI-24b and FRI-25.
- **Uses**: Swift 6.3 from the Command Line Tools (`/Library/Developer/CommandLineTools`, probed 2026-12-13), SwiftUI, `Network` (`NWConnection` with `NWEndpoint.unix(path:)`, probed against a Unix socket), Swift Testing (`import Testing`), `codesign`, `plutil`, `ditto` and `swift format`, all present on Mike's Mac. No third-party Swift package.
- **POC reference**: the POC has no Swift code. Its UI is the SwiftBar script `inbox/friday.1m.sh`, which calls the CLI (codebase summary section 12, gap 5). Nothing is ported.

## File Changes

### New Files
- `app/Package.swift` — SwiftPM manifest: library `FridayKit`, executable `Friday`, test target `FridayKitTests`.
- `app/.swift-format` — formatter and lint settings.
- `app/Resources/Info.plist` — bundle plist template (outside every target, so SwiftPM does not treat it as a resource).
- `app/scripts/install-app.sh` — the one build command.
- `app/scripts/check.sh` — lint and tests.
- `app/Sources/FridayKit/Contract/Scalars.swift` — `Timestamp`, `TaskHandle`.
- `app/Sources/FridayKit/Contract/ContractTypes.swift` — enums and result and params types.
- `app/Sources/FridayKit/Contract/Changes.swift` — `JobFieldChange`, `EngineSettingChange`.
- `app/Sources/FridayKit/Contract/Envelope.swift` — request and response envelopes, `ApiError`.
- `app/Sources/FridayKit/Contract/Methods.swift` — `EngineMethod` and the `Api` method list.
- `app/Sources/FridayKit/Client/ContractCoding.swift` — the shared `JSONEncoder` and `JSONDecoder` setup.
- `app/Sources/FridayKit/Client/EnginePaths.swift` — socket path.
- `app/Sources/FridayKit/Client/UnixSocketTransport.swift` — one request and one response over the socket.
- `app/Sources/FridayKit/Client/EngineClient.swift` — typed calls.
- `app/Sources/FridayKit/Refresh/Loadable.swift`, `RefreshLoop.swift`, `EngineFeed.swift`.
- `app/Sources/Friday/FridayApp.swift`, `app/Sources/Friday/RootView.swift`, `app/Sources/Friday/SettingsRoot.swift`.
- `app/Tests/FridayKitTests/Support/RepoPaths.swift`, `JSONValue.swift`, `ContractFixtures.swift`, `FakeEngineServer.swift`.
- `app/Tests/FridayKitTests/ContractFixtureTests.swift`, `CodingTests.swift`, `EnginePathsTests.swift`, `UnixSocketTransportTests.swift`, `EngineClientTests.swift`, `RefreshLoopTests.swift`, `LoadableTests.swift`, `SourceGuardTests.swift`.

### Modified Files
- None. FRI-1's root `.gitignore` already lists `.build/` and `.swiftpm/` without a leading slash, so they match `app/.build/` and `app/.swiftpm/`.

## Implementation Details

### Package (`app/Package.swift`)

```swift
// swift-tools-version:6.0
import PackageDescription

let package = Package(
    name: "Friday",
    platforms: [.macOS(.v14)],
    products: [.executable(name: "Friday", targets: ["Friday"])],
    targets: [
        .target(name: "FridayKit"),
        .executableTarget(name: "Friday", dependencies: ["FridayKit"]),
        .testTarget(name: "FridayKitTests", dependencies: ["FridayKit"]),
    ]
)
```

- The package lives in `app/`, next to `engine/`, and every app command runs from there. FRI-1 placed the app "at the root", and `app/` beside `engine/` keeps the root holding only folders.
- Tools version 6.0 means Swift 6 language mode with strict concurrency checks. macOS 14 is the minimum, for `@Observable`.
- No target has resources. The plist template sits in `app/Resources/`, outside `Sources/`, so the build makes no resource bundle that would need copying.
- `FridayKit` holds everything testable. The `Friday` target holds only SwiftUI scenes and views, because SwiftPM cannot `@testable import` an executable target cleanly.

### Contract types (`Contract/*.swift`)

These mirror FRI-2's definitions with FRI-13's extension. Every type is `Codable, Sendable, Equatable`. Keys go through `.convertFromSnakeCase` and `.convertToSnakeCase`, so Swift names are the camel-case form of the schema keys (`notes_first_line` → `notesFirstLine`). Enum raw values are the spec strings. An unknown enum value fails decoding, and that is never caught and defaulted.

```swift
public struct Timestamp: Codable, Sendable, Hashable, Comparable {
    public let rawValue: String
    public let date: Date
    public init(_ rawValue: String) throws
    public init(date: Date)
}
```

`Timestamp` keeps the engine's exact string. It is decoded as a single string, checked against `^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$`, and parsed with `Date.ISO8601FormatStyle(includingFractionalSeconds: true)`. Either failure throws `DecodingError.dataCorrupted` naming the value. It encodes `rawValue`. `init(date:)` formats with the same style, so `HandledQuery` can send a range the user picked. A string-backed value round-trips exactly. A `Date` that is reformatted can drift by a millisecond through floating point, which would break the fixture round-trip test. FRI-2 suggested a plain date, so this is a recorded refinement.

```swift
public struct TaskHandle: Codable, Sendable, Hashable { public let rawValue: String }
```

It is decoded as a single string and must match `^tk_[a-z2-7]{16}$`, otherwise it throws. The app never shows it.

```swift
public enum JobKey: String, Codable, Sendable, CaseIterable { case reviews, mrComments = "mr-comments", pipelines, rebases, adHoc = "ad-hoc" }
public enum TaskStatus: String, … { case new, inProgress = "in progress", needsFeedback = "needs feedback", doneAuto = "done-auto", done, cancelled }
public enum CreatedBy: String, … { case job, mike, agent }
public enum Host: String, … { case mac, bartleby }
public enum ItemAction: String, … { case done, dismiss, approve, open, resume }
public enum OutwardAction: String, … { case replyToThread = "reply_to_thread", resolveThread = "resolve_thread", awardEmoji = "award_emoji",
    postReviewNote = "post_review_note", postMrComment = "post_mr_comment", retryJob = "retry_job", rebaseMr = "rebase_mr",
    pushBranch = "push_branch", forcePushBranch = "force_push_branch" }
public enum ActionResult: String, … { case done, would, refused }
public enum JobMode: String, … { case dryRun = "dry-run", live }
public enum JobField: String, … { case enabled, mode, schedule, timezone, model, budgetUsd = "budget_usd" }
public enum EngineState: String, … { case running, paused, stopped, pausedUsage = "paused_usage" }
public enum EngineControl: String, … { case pause, resume, stop }
public enum ErrorCode: String, … { case badRequest = "bad_request", unsupportedVersion = "unsupported_version", unknownMethod = "unknown_method",
    notFound = "not_found", notAllowed = "not_allowed", invalidValue = "invalid_value", engineError = "engine_error" }

public struct TaskRow { handle: TaskHandle; name: String; job: JobKey; jobName: String; ref: String; refUrl: String?;
    status: TaskStatus; createdBy: CreatedBy; awaitingApproval: Bool; updatedAt: Timestamp; notesFirstLine: String; actions: [ItemAction] }
public struct TaskLink { handle: TaskHandle; name: String; status: TaskStatus }
public struct RunSummary { host: Host; startedAt: Timestamp; endedAt: Timestamp?; costUsd: Double?; outcome: String?;
    jobCommit: String?; jobFolderDirty: Bool? }
public struct ActionRecord { at: Timestamp; action: OutwardAction; target: String; result: ActionResult; reason: String?;
    detail: String?; runStartedAt: Timestamp? }
public struct TaskDetail { task: TaskRow; description: String; notes: String; costUsd: Double; createdAt: Timestamp; closedAt: Timestamp?;
    parent: TaskLink?; children: [TaskLink]; runs: [RunSummary]; outwardActions: [ActionRecord] }
public struct ResumeCommand { host: Host; command: String }
public struct HostCounts { mac: Int; bartleby: Int }
public struct EngineStatus { apiVersion: Int; engineVersion: String; state: EngineState; usagePausedUntil: Timestamp?;
    controls: [EngineControl]; needsMeCount: Int; running: HostCounts }
public struct JobFields { enabled: Bool?; mode: JobMode; schedule: String?; timezone: String?; model: String; budgetUsd: Double }
public struct JobProblem { file: String; field: String?; line: Int?; message: String; usingLastGood: Bool }
public struct JobView { key: JobKey; name: String; jobFile: String; folder: String; settings: JobFields?;
    editableFields: [JobField]; nextRuns: [Timestamp]; problem: JobProblem? }
public struct RepoView { project: String; defaultBranch: String; testOnly: Bool }
public struct RunLimits { mac: Int }
public struct EngineSettings { runLimits: RunLimits; checkoutPath: String; repos: [RepoView] }
public struct TaskList { items: [TaskRow] }
public struct HandledList { from: Timestamp; to: Timestamp; search: String?; items: [TaskRow] }
public struct JobList { jobs: [JobView] }
public struct NextRuns { nextRuns: [Timestamp] }
public struct EmptyParams {}
public struct TaskRef { task: TaskHandle }
public struct HandledQuery { from: Timestamp?; to: Timestamp?; search: String? }
```

All stored properties are `public let`, with a public memberwise `init` written out for the params types. Optional params fields are left out when nil, because the synthesized `encodeIfPresent` matches the schema's "may be absent" for params.

`Changes.swift`:

```swift
public enum JobFieldChange: Codable, Sendable, Equatable {
    case enabled(JobKey, Bool), mode(JobKey, JobMode), schedule(JobKey, String), timezone(JobKey, String),
         model(JobKey, String), budgetUsd(JobKey, Double)
}
public enum EngineSettingChange: Codable, Sendable, Equatable {
    case runLimitMac(Int), checkoutPath(String)
}
```

Both encode as `{ job?, field, value }` with `CodingKeys` `job`, `field`, `value`. The `field` strings are `JobField` raw values, and `run_limit_mac`, `checkout_path`. There is no Bartleby limit: Bartleby runs one task at a time (D-38). Decoding reads `field` first. An unknown field (including `run_limit_bartleby`) throws `DecodingError.dataCorrupted` naming it. The value is then decoded as that field's type. Range rules (1 to 16, budget above 0) are the engine's, not checked here.

### Envelopes (`Contract/Envelope.swift`)

```swift
struct RequestEnvelope<P: Encodable & Sendable>: Encodable, Sendable { let v: Int; let rid: String; let method: String; let params: P }
struct ResponseHead: Decodable { let v: Int; let rid: String?; let ok: Bool }
struct SuccessBody<R: Decodable>: Decodable { let result: R }
struct FailureBody: Decodable { let error: ApiError }
public struct ApiError: Codable, Sendable, Equatable, Error { public let code: ErrorCode; public let message: String; public let field: String? }
```

### Methods (`Contract/Methods.swift`)

```swift
public struct EngineMethod<Params: Codable & Sendable, Result: Codable & Sendable>: Sendable {
    public let name: String
    public let timeout: Duration
}

public enum Api {
    public static let engineStatus   = EngineMethod<EmptyParams, EngineStatus>(name: "engine.status", timeout: readTimeout)
    public static let enginePause    = EngineMethod<EmptyParams, EngineStatus>(name: "engine.pause", timeout: writeTimeout)
    public static let engineResume   = EngineMethod<EmptyParams, EngineStatus>(name: "engine.resume", timeout: writeTimeout)
    public static let engineStop     = EngineMethod<EmptyParams, EngineStatus>(name: "engine.stop", timeout: writeTimeout)
    public static let tasksNeedsMe   = EngineMethod<EmptyParams, TaskList>(name: "tasks.needsMe", timeout: readTimeout)
    public static let tasksHandled   = EngineMethod<HandledQuery, HandledList>(name: "tasks.handled", timeout: readTimeout)
    public static let tasksGet       = EngineMethod<TaskRef, TaskDetail>(name: "tasks.get", timeout: readTimeout)
    public static let tasksDone      = EngineMethod<TaskRef, TaskRow>(name: "tasks.done", timeout: writeTimeout)
    public static let tasksDismiss   = EngineMethod<TaskRef, TaskRow>(name: "tasks.dismiss", timeout: writeTimeout)
    public static let tasksApprove   = EngineMethod<TaskRef, TaskRow>(name: "tasks.approve", timeout: writeTimeout)
    public static let tasksResumeCommand = EngineMethod<TaskRef, ResumeCommand>(name: "tasks.resumeCommand", timeout: readTimeout)
    public static let jobsList       = EngineMethod<EmptyParams, JobList>(name: "jobs.list", timeout: readTimeout)
    public static let jobsCheckField = EngineMethod<JobFieldChange, NextRuns>(name: "jobs.checkField", timeout: readTimeout)
    public static let jobsSetField   = EngineMethod<JobFieldChange, JobView>(name: "jobs.setField", timeout: writeTimeout)
    public static let settingsGet    = EngineMethod<EmptyParams, EngineSettings>(name: "settings.get", timeout: readTimeout)
    public static let settingsSet    = EngineMethod<EngineSettingChange, EngineSettings>(name: "settings.set", timeout: writeTimeout)

    public static let readTimeout: Duration = .seconds(3)
    public static let writeTimeout: Duration = .seconds(10)
    public static let all: [AnyEngineMethod] = [...]   // one per method above, in this order
}

public struct AnyEngineMethod: Sendable {
    public let name: String
    let roundTripParams: @Sendable (Data) throws -> Data
    let roundTripResult: @Sendable (Data) throws -> Data
    init<P, R>(_ method: EngineMethod<P, R>)
}
```

`AnyEngineMethod` decodes a JSON value as the method's type and re-encodes it with `ContractCoding`. The fixture tests use it, and it also lists the method names. The read timeout of 3 seconds keeps a refresh under the 5-second bound. Write actions get 10 seconds, because Dismiss may stop running agents (FRI-13 calls `stopTasks`).

### Coding (`Client/ContractCoding.swift`)

```swift
public enum ContractCoding {
    public static func encoder() -> JSONEncoder   // keyEncodingStrategy .convertToSnakeCase, outputFormatting [.sortedKeys, .withoutEscapingSlashes]
    public static func decoder() -> JSONDecoder   // keyDecodingStrategy .convertFromSnakeCase
}
```

No date strategy is needed, because `Timestamp` codes itself as a string.

### Socket path (`Client/EnginePaths.swift`)

```swift
public enum EnginePaths {
    public static let maxSocketPathBytes = 103
    public static func socketPath(environment: [String: String] = ProcessInfo.processInfo.environment,
                                  home: URL = FileManager.default.homeDirectoryForCurrentUser) throws -> String
}
public enum EnginePathError: Error, Equatable, CustomStringConvertible {
    case relativeRoot(String), rootInsidePocFolder(String), tooLong(String, Int)
}
```

The rule is the same as FRI-1 and FRI-2:
- When `FRIDAY_ROOT` is set and not empty, it must be absolute and not inside `<home>/.friday`. The path is `$FRIDAY_ROOT/app-support/engine.sock`.
- Otherwise the path is `<home>/Library/Application Support/Friday/engine.sock`.
- More than 103 UTF-8 bytes throws `tooLong`.

The app is not sandboxed (it has no entitlements), so the home folder is Mike's real one, not a container.

### Transport (`Client/UnixSocketTransport.swift`)

```swift
public protocol EngineTransport: Sendable {
    func roundTrip(_ line: Data, timeout: Duration) async throws -> Data
}
public enum TransportError: Error, Equatable, Sendable {
    case unreachable(String)
    case closedBeforeResponse
    case tooLarge
    case extraData
}
public struct UnixSocketTransport: EngineTransport {
    public static let maxMessageBytes = 4 * 1024 * 1024
    public let path: String
    public init(path: String)
    public func roundTrip(_ line: Data, timeout: Duration) async throws -> Data
}
```

Each call opens one connection, sends one line, reads one line and closes. FRI-2 allows a kept-open connection, but one connection per call means an engine restart can never leave a stale connection, and a local socket connect is cheap at a 2-second interval. `line` must not contain `\n`. The transport appends it.

How `roundTrip` works:
1. `NWConnection(to: .unix(path: path), using: .tcp)` on a private serial `DispatchQueue`. A `final class Exchange: @unchecked Sendable` holds the connection, a receive buffer and the continuation, guarded by `OSAllocatedUnfairLock`. Its `finish(_ result: Result<Data, Error>)` resumes the continuation once, then calls `connection.cancel()`. Later calls do nothing.
2. `stateUpdateHandler`:
   - `.ready` → `send(line + "\n")`, then the read loop.
   - `.waiting(error)` or `.failed(error)` → `finish(.failure(TransportError.unreachable(error.localizedDescription)))`. A missing socket file shows up as `.waiting(ENOENT)`, not `.failed` (probed). Waiting must count as unreachable, or a call would hang until the timeout.
   - Other states are ignored.
3. Read loop: `receive(minimumIncompleteLength: 1, maximumLength: 65_536)` appends to the buffer.
   - When the buffer holds a `0x0A` byte: if any bytes follow it, `extraData`; else success with the bytes before it.
   - Buffer over `maxMessageBytes` with no newline → `tooLarge`.
   - `isComplete` with no newline, or a receive error → `closedBeforeResponse`.
   - Otherwise it receives again.
4. Timeout: `queue.asyncAfter(deadline: .now() + timeout)` → `finish(.failure(.unreachable("no answer within <n> s")))`.
5. The call is wrapped in `withTaskCancellationHandler`. Cancellation finishes with `CancellationError` and cancels the connection.

### Client (`Client/EngineClient.swift`)

```swift
public enum EngineClientError: Error, Equatable, Sendable {
    case unreachable(socketPath: String, reason: String)
    case api(ApiError)
    case protocolViolation(String)
    case configuration(String)
}

public struct EngineClient: Sendable {
    public init(transport: any EngineTransport, socketPath: String, makeRid: @escaping @Sendable () -> String = { UUID().uuidString })
    public static func live() -> EngineClient
    public func call<P, R>(_ method: EngineMethod<P, R>, _ params: P) async throws -> R
}
```

`call`:
1. Encode `RequestEnvelope(v: 1, rid: makeRid(), method: method.name, params: params)` with `ContractCoding.encoder()`. Over `maxMessageBytes` → `protocolViolation("request too large")`.
2. `transport.roundTrip(data, timeout: method.timeout)`. Errors map like this:
   - `unreachable` and `closedBeforeResponse` → `.unreachable(socketPath:reason:)`. The engine went away mid-call; that is how a restart or crash looks. The app then shows "not reachable" with Start Engine, which is right while launchd restarts it.
   - `tooLarge` and `extraData` → `.protocolViolation`.
   - `CancellationError` is rethrown.
3. Decode `ResponseHead`.
   - `v != 1` → `protocolViolation("engine answered with version <v>")`.
   - `ok == true`: `rid` must equal the sent rid, then decode `SuccessBody<R>`.
   - `ok == false`: decode `FailureBody`. A non-null `rid` that does not match → `protocolViolation`. Otherwise throw `.api(error)`.
   - Any `DecodingError` → `protocolViolation("<method>: <coding path joined by '.'>: <debugDescription>")`, so an off-contract field is named.

`live()` builds the client from `EnginePaths.socketPath()`. If that throws, it returns a client whose transport always fails with `.configuration(<description>)`, so the window shows the problem instead of crashing.

No method is retried. A retried Done could close a task twice. The refresh loop's next tick is the retry for reads.

### Loadable and refresh (`Refresh/*.swift`)

```swift
public enum Loadable<Value: Sendable>: Sendable {
    case loading
    case unreachable
    case failed(String)
    case loaded(Value)

    public static func capture(_ body: () async throws -> Value) async -> Loadable<Value>
}
```

`capture` maps errors as follows:
- `EngineClientError.unreachable` → `.unreachable`.
- `.api(e)` → `.failed(e.message)`. 04 FR-9 and FRI-13 say the message is shown as given.
- `.protocolViolation(m)` → `.failed("Friday could not read the engine's answer: \(m)")`.
- `.configuration(m)` → `.failed(m)`.
- Any other error → `.failed(String(describing: error))`.
- `CancellationError` → `.loading`. Cancellation happens only on shutdown.

These four cases are the inputs to 04 FR-17 to FR-20. FRI-24a owns the messages and views.

```swift
@MainActor
public final class RefreshLoop {
    public typealias Sleeper = @Sendable (Duration) async throws -> Void
    public static let defaultInterval: Duration = .seconds(2)
    public init(interval: Duration = defaultInterval, sleep: @escaping Sleeper = { try await Task.sleep(for: $0) })
    public func add(_ refresher: @escaping @MainActor () async -> Void)
    public func start()
    public func stop()
    public func refreshNow()
    public private(set) var tickCount: Int
}
```

- `start()` is idempotent. It runs one tick at once, then loops `sleep(interval)` and then tick until `stop()` or cancellation. A thrown `sleep` ends the loop.
- A tick runs every refresher in a `withTaskGroup` and waits for all of them. `isTicking` guards it. A periodic tick that comes due while one is running is skipped.
- `refreshNow()` starts a tick at once if none is running. Otherwise it sets `pending`, and exactly one more tick follows the running one. FRI-24b calls it after Done, Dismiss and Approve, so the row moves at once (04 AC-3).
- The 5-second bound: a change is seen at the next tick, at most 2 seconds later, plus one read call. That is well under 5 seconds whenever the engine answers. When it does not, the 3-second read timeout reports "not reachable" by the following tick.

```swift
@MainActor @Observable
public final class EngineFeed {
    public private(set) var status: Loadable<EngineStatus> = .loading
    public init(client: EngineClient)
    public func refresh() async   // status = await .capture { try await client.call(Api.engineStatus, EmptyParams()) }
}
```

Once a load has succeeded, a later `.loading` result (cancellation) does not overwrite `status`.

### App (`Sources/Friday/*.swift`)

```swift
@main
struct FridayApp: App {
    @State private var feed: EngineFeed
    private let refresh: RefreshLoop
    init()   // client = .live(); feed = EngineFeed(client:); refresh = RefreshLoop(); refresh.add { await feed.refresh() }; refresh.start()
    var body: some Scene {
        Window("Friday", id: "main") { RootView(feed: feed) }
        Settings { SettingsRoot() }
    }
}
```

- `RootView` is a placeholder that FRI-24a replaces. It shows one standard `Text` line per state: `ProgressView()` while loading, "Engine: <state raw value>" when loaded, "Friday's engine is not running" when unreachable, and the message when failed.
- `SettingsRoot` is an empty `Form` that FRI-26 fills.
- One `Window` scene gives one main window (04 FR-1). There is no `WindowGroup`, no `MenuBarExtra`, no `NSStatusItem` and no `UserNotifications` import.

### Bundle plist (`app/Resources/Info.plist`)

Keys:
- `CFBundleExecutable` `Friday`, `CFBundleIdentifier` `com.gravitycar.friday`, `CFBundleName` `Friday`, `CFBundleDisplayName` `Friday`, `CFBundlePackageType` `APPL`.
- `CFBundleShortVersionString` `1.0`, and `CFBundleVersion` `0`, which the script replaces.
- `FridayCommit` `unknown`, which the script replaces.
- `LSMinimumSystemVersion` `14.0`, `LSApplicationCategoryType` `public.app-category.developer-tools`, `NSHighResolutionCapable` true.
- `NSAppleEventsUsageDescription` "Friday opens Terminal to resume an agent's session." FRI-24b drives Terminal for Resume, and macOS needs this string to ask Mike once.

The identifier matches the engine's `com.gravitycar.friday.engine` launchd family (FRI-15). It also keys the app's `UserDefaults`, which FRI-24a uses for window frame memory.

### Build command (`app/scripts/install-app.sh`)

Usage: `app/scripts/install-app.sh [--dest <dir>] [--no-install] [--open]`. The default `--dest` is `$HOME/Applications`. It works from any current folder: `APP_DIR` is the script's parent folder, and `REPO` is `APP_DIR/..`.

Steps, under `set -euo pipefail`. Any failure exits non-zero with a one-line reason:
1. Refuse to run as root: `[[ $EUID -eq 0 ]]` → "Run this as yourself, not with sudo." and exit 2.
2. Require `swift`, `codesign`, `plutil`, `ditto` and `git` on `PATH`, naming any that is missing.
3. `swift build -c release --package-path "$APP_DIR" --product Friday`, then `BIN=$(swift build -c release --package-path "$APP_DIR" --show-bin-path)`.
4. Stage a fresh `"$APP_DIR/.build/bundle/Friday.app"`: `Contents/MacOS/Friday` (copy of `$BIN/Friday`), `Contents/Info.plist` (copy of the template), `Contents/PkgInfo` (`APPL????`). If any `$BIN/*.bundle` exists, fail with "unexpected resource bundle", because nothing copies it.
5. `plutil -replace CFBundleVersion -string "$(git -C "$REPO" rev-list --count HEAD)"`. Then `plutil -replace FridayCommit -string "<short sha>[-dirty]"`, where dirty means `git -C "$REPO" status --porcelain -- app` is not empty. Then `plutil -lint`.
6. Sign:
   `codesign --force --sign - --timestamp=none --identifier com.gravitycar.friday --requirements '=designated => identifier "com.gravitycar.friday"' "$STAGE"`
   then `codesign --verify --strict "$STAGE"`. The explicit requirement keeps the app's identity stable across rebuilds. An ad hoc signature otherwise identifies the app by its hash, and macOS would ask again for the Terminal automation grant after every build. Both commands were probed on Mike's Mac, and the bundle verified. The app has no hardened runtime and no entitlements, so it is not sandboxed.
7. With `--no-install`, print the staged path and stop.
8. Install:
   - `mkdir -p "$DEST"`.
   - If `pgrep -f "$DEST/Friday.app/Contents/MacOS/Friday"` finds a process, run `osascript -e 'tell application id "com.gravitycar.friday" to quit'` and wait up to 10 seconds for it to exit. If it is still running, fail with "Quit Friday and run again". The script never kills the app.
   - `ditto "$STAGE" "$DEST/Friday.app.installing"`, `rm -rf "$DEST/Friday.app"`, `mv "$DEST/Friday.app.installing" "$DEST/Friday.app"`.
   - `codesign --verify --strict "$DEST/Friday.app"`.
   - Print "Installed <path> (<version>, <commit>)".
9. With `--open`, run `open "$DEST/Friday.app"`.

The build is local, so it adds no quarantine attribute, and Gatekeeper lets the ad hoc app launch. Nothing outside `$DEST` and `app/.build/` is written.

### Lint and tests (`app/scripts/check.sh`)

1. `swift format lint --strict --recursive --configuration "$APP_DIR/.swift-format" Sources Tests Package.swift`.
2. `swift test --package-path "$APP_DIR"`, adding the flags below when `$(xcode-select -p)/Library/Developer/Frameworks/Testing.framework` exists:
   - `-Xswiftc -F<dir>`
   - `-Xlinker -F<dir>`
   - `-Xlinker -rpath -Xlinker <dir>`
   - `-Xlinker -rpath -Xlinker $(xcode-select -p)/Library/Developer/usr/lib`

   Command Line Tools ship `Testing.framework` but no XCTest, and `swift test` does not find the framework on its own. It was probed: it fails with "no such module 'Testing'" without the flags and passes with them. With full Xcode the folder does not exist and no flags are added.

`app/.swift-format`: `{ "version": 1, "lineLength": 120, "indentation": { "spaces": 4 } }`.

## Error Handling
- No socket file, refused connection, no permission, or no answer in time → `EngineClientError.unreachable`, then `Loadable.unreachable`.
- The engine closes the connection before answering → `.unreachable`.
- The engine refuses → `.api(ApiError)`, then `.failed(message)` with the engine's text unchanged.
- An off-contract answer (unknown enum value, missing field, bad handle or timestamp, wrong `rid`, wrong `v`, over 4 MiB, a second line) → `.protocolViolation` naming the method and field. It is never dropped or defaulted.
- A bad `FRIDAY_ROOT` or an overlong socket path → `.configuration`, shown as a failure in the window.
- The build script fails loudly on root, a missing tool, a build error, a resource bundle, a bad plist, a signing or verify failure, or a running app that will not quit.

## Unit Test Specifications

All tests use Swift Testing (`@Test`, `#expect`, `#require`). Names describe behavior only. Test support:
- `RepoPaths.repoRoot` is `#filePath` with four `deletingLastPathComponent()` calls. It is `#require`d to contain `contract/friday-api.schema.json`, so a moved test fails loudly.
- `JSONValue` is a `Codable` enum (null, bool, number as `Double`, string, array, object). Its `strippingNulls()` drops null object members. The Swift encoder leaves out nil optionals, and the engine side already checks that required nullable keys are present (FRI-2's ajv tests).
- `ContractFixtures.load()` reads every `contract/fixtures/**/*.json` except folders starting `mcp.`. It throws, naming the file, on a shape other than FRI-2's.
- `FakeEngineServer(path:reply:)` is a POSIX `AF_UNIX` listener on its own `Thread`. Its `reply` closure takes `(String) -> FakeReply`, where `FakeReply` is `.line(String)`, `.raw([Data], gap: Duration)`, `.silent` or `.close`. It records requests and the open-connection count. `FakeEngineServer.fixtureReplay(_:)` answers a request whose method and params `JSONValue` equal a fixture's with that fixture's response, with the `rid` rewritten. It answers anything else with an `engine_error` "no fixture for <method>". Socket paths are `FileManager.default.temporaryDirectory` plus an 8-character name, and are `#require`d to fit 103 bytes.

### Contract fixtures (`ContractFixtureTests.swift`)

| Case | Expected |
|---|---|
| Method list matches the schema | `Api.all` names equal `definitions.MethodName.enum` from the schema minus names starting `mcp.` |
| Every method has a success fixture | each `Api.all` name has at least one `ok: true` fixture |
| Success results decode and round-trip | for each `ok: true` fixture, `roundTripResult(result)` decoded as `JSONValue` equals the fixture `result` with nulls stripped |
| Error responses decode | each `ok: false` fixture decodes to `ApiError`, and its `code` raw value equals the fixture's |
| Valid requests re-encode exactly | for each fixture with `request` and `request_valid` true, the params round-trip, and a `RequestEnvelope` with the fixture `rid` encodes to the fixture request as `JSONValue` |
| Invalid params are refused | each fixture with `request_valid: false`, `v` 1 and a known method fails `roundTripParams` (the numeric task case) |
| No-good-version job decodes | `jobs.list/no-good-version.json` gives a `JobView` with `settings == nil` and a `problem` |
| Action detail decodes | every `ActionRecord` in the `tasks.get` fixtures decodes, and at least one has a non-nil `detail` |
| MCP fixtures ignored | the loader returns no file under `mcp.*`, even when such folders exist |

### Coding (`CodingTests.swift`)

| Case | Input | Expected |
|---|---|---|
| Timestamp keeps its text | `"2026-12-13T15:04:05.123Z"` | `rawValue` unchanged, `date` correct, re-encodes identically |
| Timestamp without millis | `"2026-12-13T15:04:05Z"` | decoding throws |
| Timestamp with offset | `"2026-12-13T15:04:05.123+01:00"` | throws |
| Bad handle | `"tk_ABC"` | throws |
| Unknown engine state | `engine.status` result with `state: "sleeping"` | throws |
| Status with spaces | `"needs feedback"` | `.needsFeedback` |
| Budget change encodes | `.budgetUsd(.reviews, 5)` | `{"field":"budget_usd","job":"reviews","value":5}` |
| Ad-hoc mode change encodes | `.mode(.adHoc, .live)` | `{"field":"mode","job":"ad-hoc","value":"live"}` |
| Disallowed job field | `{"job":"reviews","field":"profile","value":"x"}` | throws naming `profile` |
| Wrong value type | `{"job":"reviews","field":"budget_usd","value":"5"}` | throws |
| Setting change encodes | `.runLimitMac(3)` | `{"field":"run_limit_mac","value":3}` |
| No Bartleby limit field | `{"field":"run_limit_bartleby","value":1}` | throws naming `run_limit_bartleby` |
| Settings with a Mac limit only | `settings.get/defaults.json` | `runLimits.mac` decodes; the result has no Bartleby limit |
| Empty handled query | `HandledQuery(from: nil, to: nil, search: nil)` | `{}` |

### Socket path (`EnginePathsTests.swift`)

| Case | Expected |
|---|---|
| Default | env empty, home `/Users/x` → `/Users/x/Library/Application Support/Friday/engine.sock` |
| Override | `FRIDAY_ROOT=/tmp/fr` → `/tmp/fr/app-support/engine.sock` |
| Empty override | `FRIDAY_ROOT=""` → default path |
| Relative override | `FRIDAY_ROOT=rel` → `relativeRoot("rel")` |
| Inside the POC folder | `FRIDAY_ROOT=/Users/x/.friday/a` → `rootInsidePocFolder` |
| Too long | 120-character absolute root → `tooLong` with the byte count |

### Transport (`UnixSocketTransportTests.swift`)

| Case | Setup | Expected |
|---|---|---|
| One exchange | server replies `.line("{\"a\":1}")` | returns those bytes, and the server saw the request ending in `\n` |
| No socket file | no server | `unreachable` within 1 s |
| Stale socket file | server bound, then its listener closed without unlink | `unreachable` |
| Silent server | `.silent`, timeout 200 ms | `unreachable` mentioning the timeout, and the connection is closed |
| Closed without answer | `.close` | `closedBeforeResponse` |
| Reply in pieces | `.raw(["{\"a\"", ":1}\n"], gap: 50 ms)` | whole line |
| Split multibyte character | `é` split between two pieces | decodes whole |
| Over the limit | 4 MiB + 1 bytes with no newline | `tooLarge` |
| Two lines | `"{}\n{}\n"` | `extraData` |
| Cancelled caller | `.silent`, calling task cancelled after 50 ms | throws `CancellationError`, and the server sees the connection close |

### Client (`EngineClientTests.swift`)

| Case | Expected |
|---|---|
| Typed call | `fixtureReplay`: `call(Api.tasksGet, TaskRef(task: pl4 handle))` returns a `TaskDetail` named "Pipelines ion!4657, failed unit tests" |
| Engine refusal | `tasks.approve` on `tk_rv3wz7kd2qe5nxpa` → `.api` with `.notAllowed` |
| Request on the wire | server records the line; `call(Api.jobsSetField, .budgetUsd(.reviews, 5))` sends `v` 1, the injected `rid`, `method` `jobs.setField` and snake-case params |
| Wrong rid | server echoes another `rid` → `.protocolViolation` |
| Wrong version | server answers `v: 2` → `.protocolViolation` |
| Off-contract result | `{}` for `engine.status` → `.protocolViolation` whose text names `engine.status` and a missing key |
| Error with null rid | `{"v":1,"rid":null,"ok":false,"error":{...}}` → `.api` |
| Unreachable names the path | no server → `.unreachable(socketPath: <path>, …)` |
| Bad configuration | `FRIDAY_ROOT=rel` passed through `live()`'s path builder → every call throws `.configuration` |
| Concurrent calls | two calls started together both succeed, each on its own connection |

### Refresh (`RefreshLoopTests.swift`), with a sleeper driven by an `AsyncStream` the test controls

| Case | Expected |
|---|---|
| Start ticks at once | after `start()`, one tick before any sleep returns |
| Interval | the sleeper is called with 2 s |
| Periodic ticks | each sleeper release gives one more tick |
| Refresh during a tick | `refreshNow()` twice while a refresher is suspended → exactly one extra tick afterwards |
| Refresh while idle | `refreshNow()` during the sleep → a tick at once |
| Stop | after `stop()`, releasing the sleeper gives no tick |
| Start twice | `start()` twice → one loop (tick count advances once per release) |
| All refreshers run | three added refreshers each run once per tick |

### Loadable (`LoadableTests.swift`)

| Case | Expected |
|---|---|
| Unreachable | `.unreachable` |
| API error | `.failed` with the engine's message unchanged |
| Protocol violation | `.failed` starting "Friday could not read the engine's answer" |
| Success | `.loaded(value)` |
| Feed keeps a good value on cancel | `EngineFeed` loaded, then a cancelled refresh → still `.loaded` |

### Source guard (`SourceGuardTests.swift`)

| Case | Expected |
|---|---|
| No menu bar item or notification API | no file under `app/Sources/` contains `MenuBarExtra`, `NSStatusBar`, `NSStatusItem`, `UserNotifications` or `NSUserNotification` |
| One window scene | `FridayApp.swift` contains `Window(` and no `WindowGroup` |

### Key scenario: the engine renames a field
**Setup**: FRI-2's schema and fixtures rename `notes_first_line`, and the engine passes.
**Action**: `app/scripts/check.sh`.
**Expected**: "Success results decode and round-trip" fails on `tasks.needsMe/three-items.json`, naming `items.0.notes_first_line`. The app cannot ship until `TaskRow` changes.

### Build smoke check (run by hand and in FRI-29's runbook)
`app/scripts/install-app.sh --dest "$(mktemp -d)"` exits 0, and then:
- `codesign -dv` shows `Signature=adhoc` and `Identifier=com.gravitycar.friday`.
- `plutil -extract CFBundleIdentifier raw` gives `com.gravitycar.friday`.
- `lipo -archs Contents/MacOS/Friday` gives `arm64`.

Run as `sudo`, it exits 2 before building.

## Notes
- Commit/MR title: `feat(app): scaffold the Friday app with its build command and engine client`. The change is all new code.
- Build check: `app/scripts/check.sh`, then `app/scripts/install-app.sh --no-install`.
- No mechanism for loading, error or empty states exists in the repo (FRI-2 and FRI-13 Notes defer them to the app). `Loadable` is new and is the one mapping later app items use.
- The first release build takes about 40 seconds on Mike's Mac (probed). Later builds are incremental.
- Closing the only `Window` scene may quit a SwiftUI app. The Dock badge (FRI-25) needs the app to stay running, so see the ask below.
- No secret is involved anywhere in this item.

## Cross-plan notes
- FRI-1 (interpreted): the Swift package lives in `app/`, beside `engine/`. FRI-1's unanchored `.build/` and `.swiftpm/` ignore rules cover it, so no root change is needed.
- FRI-2 (followed, with two refinements): snake-case key strategies, spec-string enums that fail on unknown values, `NWEndpoint.unix(path:)` with newline framing, fixtures read through `#filePath`, and decode plus request-equality fixture checks. The refinements:
  - Timestamps are a string-backed `Timestamp` rather than a reformatted `Date`, for exact round-trips.
  - The app opens one connection per call, and maps "closed before an answer" to unreachable, where FRI-2's TypeScript client maps it to a protocol error. In the app, a closed connection means the engine restarted, and "not reachable" with Start Engine is the right thing to show.
- FRI-13 (followed): `ActionRecord.detail` decodes as `String?`, and `JobView.settings` as `JobFields?`. `ApiError.message` reaches the view unchanged through `Loadable.failed`.
- FRI-14 (followed): fixture folders and method names starting `mcp.` are skipped. The app never sends a run binding.
- Ask: to FRI-24a: replace `RootView` with the tabs. Fetch the lists through `EngineClient` and register each list's refresh with `RefreshLoop.add`. Map states from `Loadable`. Key window frame memory to the bundle's `UserDefaults`.
- Ask: to FRI-24b: call `RefreshLoop.refreshNow()` after Done, Dismiss and Approve. The plist already carries `NSAppleEventsUsageDescription` for Terminal.
- Ask: to FRI-25: read engine state from `EngineFeed.status`. Keep the app running when the window closes (an `NSApplicationDelegateAdaptor` returning false from `applicationShouldTerminateAfterLastWindowClosed`), so the badge stays live.
- Ask: to FRI-26: fill `SettingsRoot` using `Api.jobsList`, `jobsCheckField`, `jobsSetField`, `settingsGet` and `settingsSet`.
- Ask: to FRI-29: for 04 AT-8, run `app/scripts/install-app.sh --open` and check that the app launches. Record the smoke checks above.

## Code Comment Guidelines
Avoid comments in code. Details around why code was written or what it does belong in the git commit, not in the source files. Comments which are absolutely vital (security warnings, "do not edit" notes, a `gitleaks:allow` suppression marker on a fixture value) may be included in the source files. So-called 'step comments', i.e. '// initialize connection', '// provide user name', etc. should never be placed in source files. Never reference a spec, plan, or decision-record ID in a code comment, such as '// per AC-3' or '// see D-10'. The ID means nothing to a reader without that document open, and that context belongs in the plan or the git commit, not the source file. This rule applies equally to test names and descriptions (`@Test("...")`, `@Suite("...")`). Name the behavior under test, never the criterion or plan ID.

## Revision 2026-12-13
- D-38 (handed on by the part 1 revision): Bartleby runs one task at a time with no editable limit. `EngineSettings.runLimits` is now a new `RunLimits { mac }` (was `HostCounts`, which still serves `EngineStatus.running`), `EngineSettingChange` drops `runLimitBartleby` and the `run_limit_bartleby` encoding, and decoding that field now throws as an unknown field. Added two coding test rows. This matches FRI-2's revised contract.
