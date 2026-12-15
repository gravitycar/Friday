import Foundation
import Testing

@testable import FridayKit

@MainActor
private struct Rig {
    let loop: RefreshLoop
    let actions: ItemActions
    let terminal: FakeTerminal
    let opener: FakeOpener
    let ticks: Recorder<Int>

    init(client: EngineClient, terminal: FakeTerminal = FakeTerminal(), opener: FakeOpener = FakeOpener()) {
        let loop = RefreshLoop()
        let ticks = Recorder<Int>()
        loop.add { await ticks.add(1) }
        self.loop = loop
        self.ticks = ticks
        self.terminal = terminal
        self.opener = opener
        actions = ItemActions(
            change: Rig.change(client), resume: { try await client.call(Api.tasksResumeCommand, TaskRef(task: $0)) },
            refresh: loop, terminal: terminal, opener: opener)
    }

    private static func change(_ client: EngineClient) -> ItemActions.Change {
        { action, handle in
            let ref = TaskRef(task: handle)
            switch action {
            case .done: _ = try await client.call(Api.tasksDone, ref)
            case .dismiss: _ = try await client.call(Api.tasksDismiss, ref)
            case .approve: _ = try await client.call(Api.tasksApprove, ref)
            case .open, .resume: preconditionFailure("not an engine change")
            }
        }
    }

    func ticked(_ count: Int) async -> Bool {
        await settle { await ticks.items.count >= count }
        return await ticks.items.count >= count
    }
}

@MainActor
@Suite struct ItemActionsTests {
    private func replay(_ folders: [String]) throws -> FakeEngineServer {
        let fixtures = try ContractFixtures.load().filter { folders.contains($0.folder) }
        return try FakeEngineServer(reply: FakeEngineServer.fixtureReplay(fixtures))
    }

    private func methods(_ server: FakeEngineServer) throws -> [String] {
        try server.requests.map { try #require(try JSONValue.parse($0)["method"]?.stringValue) }
    }

    @Test(arguments: [
        ("tasks.done", ItemAction.done, "tk_pl4nqcxr7mzk3fwa"),
        ("tasks.dismiss", ItemAction.dismiss, "tk_rv3wz7kd2qe5nxpa"),
        ("tasks.approve", ItemAction.approve, "tk_ad6hc5tqm2vy4rbe"),
    ])
    func changeSendsExactlyOneMethodWithTheHandle(folder: String, action: ItemAction, handle: String) async throws {
        let server = try replay([folder])
        let rig = Rig(client: fixtureClient(server))
        var row = try DetailFixtures.row(0, actions: [action.rawValue])
        row = try replacingHandle(row, handle)
        await rig.actions.perform(action, on: row)
        #expect(try methods(server) == [folder])
        let request = try JSONValue.parse(try #require(server.requests.first))
        #expect(request["params"]?["task"]?.stringValue == handle)
        #expect(request["params"]?.strippingNulls() == (try JSONValue.parse("{\"task\":\"\(handle)\"}")))
        #expect(rig.actions.error(for: row.handle) == nil)
        #expect(await rig.ticked(1))
        #expect(rig.terminal.opened.isEmpty)
    }

    private func replacingHandle(_ row: TaskRow, _ handle: String) throws -> TaskRow {
        var object = try #require(
            try JSONSerialization.jsonObject(with: ContractCoding.encoder().encode(row)) as? [String: Any])
        object["handle"] = handle
        return try ContractCoding.decoder().decode(TaskRow.self, from: JSONSerialization.data(withJSONObject: object))
    }

    @Test func refusalIsShownOnTheRowAndNothingRefreshes() async throws {
        let server = try replay(["tasks.done"])
        let rig = Rig(client: fixtureClient(server))
        let row = try replacingHandle(try DetailFixtures.row(0, actions: ["done"]), "tk_rb2gs6vn3hdq7mxe")
        await rig.actions.perform(.done, on: row)
        #expect(rig.actions.error(for: row.handle) == (try DetailFixtures.errorMessage("tasks.done/closed-task.json")))
        try? await Task.sleep(for: .milliseconds(100))
        #expect(await rig.ticks.items.isEmpty)
        #expect(rig.actions.busy.isEmpty)
    }

    @Test func approvingAJobTaskShowsTheEnginesMessage() async throws {
        let server = try replay(["tasks.approve"])
        let rig = Rig(client: fixtureClient(server))
        let row = try replacingHandle(try DetailFixtures.row(0, actions: ["approve"]), "tk_pl4nqcxr7mzk3fwa")
        await rig.actions.perform(.approve, on: row)
        #expect(
            rig.actions.error(for: row.handle) == (try DetailFixtures.errorMessage("tasks.approve/job-task.json")))
    }

    @Test func unreachableEngineSaysSo() async throws {
        let rig = Rig(client: deadClient())
        let row = try DetailFixtures.row(0, actions: ["done"])
        await rig.actions.perform(.done, on: row)
        #expect(rig.actions.error(for: row.handle) == "Friday's engine is not running. Try again when it is.")
        #expect(await rig.ticks.items.isEmpty)
    }

    @Test func errorClearsOnTheNextSuccessfulTry() async throws {
        let fail = Script<Void>(
            .failure(EngineClientError.api(ApiError(code: .notAllowed, message: "Nope.", field: nil))))
        let loop = RefreshLoop()
        let actions = ItemActions(
            change: { _, _ in try await fail.run() }, resume: { _ in throw CancellationError() }, refresh: loop,
            terminal: FakeTerminal(), opener: FakeOpener())
        let row = try DetailFixtures.row(0, actions: ["done"])
        await actions.perform(.done, on: row)
        #expect(actions.error(for: row.handle) == "Nope.")
        await fail.set(.success(()))
        await actions.perform(.done, on: row)
        #expect(actions.error(for: row.handle) == nil)
    }

    @Test func secondClickWhileBusyIsIgnored() async throws {
        let hold = Hold()
        let calls = Script<Void>(.success(()))
        let loop = RefreshLoop()
        let actions = ItemActions(
            change: { _, _ in
                try await calls.run()
                await hold.wait()
            }, resume: { _ in throw CancellationError() }, refresh: loop, terminal: FakeTerminal(),
            opener: FakeOpener())
        let row = try DetailFixtures.row(0, actions: ["done", "dismiss"])
        let first = Task { await actions.perform(.done, on: row) }
        await settle { await hold.arrivals == 1 }
        #expect(actions.busy.contains(row.handle))
        await actions.perform(.done, on: row)
        await actions.perform(.dismiss, on: row)
        #expect(await calls.calls == 1)
        await hold.release()
        await first.value
        #expect(actions.busy.isEmpty)
        #expect(await calls.calls == 1)
    }

    @Test func buttonsAreTheEnginesActionsInOrder() throws {
        let rig = Rig(client: deadClient())
        let row = try DetailFixtures.row(0, actions: ["resume", "open"])
        #expect(rig.actions.buttons(for: row) == [.resume, .open])
        let other = try DetailFixtures.row(1, actions: ["approve", "dismiss", "done"])
        #expect(rig.actions.buttons(for: other) == [.approve, .dismiss, .done])
    }

    @Test func anActionTheRowDoesNotOfferTraps() async {
        await #expect(processExitsWith: .failure) {
            try await Task { @MainActor in
                let row = try DetailFixtures.row(0, actions: ["done"])
                let actions = ItemActions(
                    change: { _, _ in }, resume: { _ in throw CancellationError() }, refresh: RefreshLoop(),
                    terminal: FakeTerminal(), opener: FakeOpener())
                await actions.perform(.approve, on: row)
            }.value
        }
    }

    @Test(arguments: [
        ("tasks.resumeCommand/mac.json", "tk_pl4nqcxr7mzk3fwa", "cd '/Users/mike/work/ion-4657'"),
        ("tasks.resumeCommand/bartleby.json", "tk_fx7ka3pm4wre2cyb", "ssh -t bartleby"),
    ])
    func resumeHandsTheEnginesCommandToTheLauncher(file: String, handle: String, prefix: String) async throws {
        let server = try replay(["tasks.resumeCommand"])
        let terminal = FakeTerminal()
        let rig = Rig(client: fixtureClient(server), terminal: terminal)
        let row = try replacingHandle(try DetailFixtures.row(0, actions: ["resume"]), handle)
        await rig.actions.perform(.resume, on: row)
        let expected = try ContractCoding.decoder().decode(
            ResumeCommand.self, from: Data(try DetailFixtures.resultText(file).utf8)
        ).command
        #expect(terminal.opened == [expected])
        #expect(expected.hasPrefix(prefix))
        #expect(try methods(server) == ["tasks.resumeCommand"])
        #expect(rig.actions.error(for: row.handle) == nil)
        try? await Task.sleep(for: .milliseconds(100))
        #expect(await rig.ticks.items.isEmpty)
    }

    @Test func resumeWithoutASessionShowsTheMessageAndSkipsTerminal() async throws {
        let server = try replay(["tasks.resumeCommand"])
        let terminal = FakeTerminal()
        let rig = Rig(client: fixtureClient(server), terminal: terminal)
        let row = try replacingHandle(try DetailFixtures.row(0, actions: ["resume"]), "tk_rb2gs6vn3hdq7mxe")
        await rig.actions.perform(.resume, on: row)
        #expect(
            rig.actions.error(for: row.handle)
                == (try DetailFixtures.errorMessage("tasks.resumeCommand/no-run.json")))
        #expect(terminal.opened.isEmpty)
    }

    @Test func terminalFailureShowsItsMessage() async throws {
        let server = try replay(["tasks.resumeCommand"])
        let rig = Rig(client: fixtureClient(server), terminal: FakeTerminal(failure: TerminalError("x")))
        let row = try replacingHandle(try DetailFixtures.row(0, actions: ["resume"]), "tk_pl4nqcxr7mzk3fwa")
        await rig.actions.perform(.resume, on: row)
        #expect(rig.actions.error(for: row.handle) == "x")
    }

    @Test func openWebLink() async throws {
        let opener = FakeOpener()
        let rig = Rig(client: deadClient(), opener: opener)
        let row = try DetailFixtures.row(0, actions: ["open"])
        await rig.actions.perform(.open, on: row)
        #expect(
            opener.opened == [.web(try #require(URL(string: "https://gitlab.com/metarouter/ion/-/merge_requests/1")))])
        #expect(rig.actions.error(for: row.handle) == nil)
    }

    @Test func openFileLinkRevealsIt() async throws {
        let opener = FakeOpener()
        let rig = Rig(client: deadClient(), opener: opener)
        let text = "file:///Users/mike/projects/Friday/jobs/reviews/job.md"
        let row = try DetailFixtures.row(0, actions: ["open"], refUrl: text)
        await rig.actions.perform(.open, on: row)
        #expect(opener.opened == [.file(try #require(URL(string: text)))])
    }

    @Test(arguments: [nil, "http://example.com/x", "javascript:alert(1)"] as [String?])
    func openWithoutAUsableLinkShowsAnError(refUrl: String?) async throws {
        let opener = FakeOpener()
        let rig = Rig(client: deadClient(), opener: opener)
        let row = try DetailFixtures.row(0, actions: ["open"], refUrl: refUrl)
        await rig.actions.perform(.open, on: row)
        #expect(opener.opened.isEmpty)
        #expect(rig.actions.error(for: row.handle) == "Friday cannot open this item's link.")
    }

    @Test func openerFailureShowsItsMessage() async throws {
        let rig = Rig(
            client: deadClient(), opener: FakeOpener(failure: OpenError(message: "macOS could not open the link.")))
        let row = try DetailFixtures.row(0, actions: ["open"])
        await rig.actions.perform(.open, on: row)
        #expect(rig.actions.error(for: row.handle) == "macOS could not open the link.")
    }

    @Test func pruneKeepsOnlyListedHandles() async throws {
        let rig = Rig(client: deadClient())
        let a = try DetailFixtures.row(0, actions: ["done"])
        let b = try DetailFixtures.row(1, actions: ["done"])
        await rig.actions.perform(.done, on: a)
        await rig.actions.perform(.done, on: b)
        #expect(rig.actions.errors.count == 2)
        rig.actions.prune(keeping: [a.handle])
        #expect(rig.actions.error(for: a.handle) != nil)
        #expect(rig.actions.error(for: b.handle) == nil)
    }

    @Test func doneMovesTheRowOutOfNeedsMe() async throws {
        let rows = try RowBuilder.rows(3)
        let closed = ClosedFlag()
        let server = try scriptedServer { method, task in
            switch method {
            case "tasks.needsMe":
                let list = try? RowBuilder.taskList(closed.isSet ? Array(rows.dropFirst()) : rows)
                let data = list.flatMap { try? ContractCoding.encoder().encode($0) } ?? Data()
                return .ok(String(decoding: data, as: UTF8.self))
            case "tasks.done":
                closed.set()
                let data = (try? ContractCoding.encoder().encode(rows[0])) ?? Data()
                return .ok(String(decoding: data, as: UTF8.self))
            default:
                return .refused(code: "engine_error", message: "unexpected \(method) \(task ?? "")")
            }
        }
        let client = fixtureClient(server)
        let loop = RefreshLoop()
        let model = MainWindowModel(client: client, refresh: loop)
        loop.refreshNow()
        await settle { model.rows(for: .needsMe).count == 3 }
        #expect(model.rows(for: .needsMe).count == 3)
        let before = server.requests.count
        let target = rows[0]
        await model.actions.perform(.done, on: target)
        await settle { model.rows(for: .needsMe).count == 2 }
        #expect(model.rows(for: .needsMe).map(\.handle) == rows.dropFirst().map(\.handle))
        #expect(model.actions.error(for: target.handle) == nil)
        let sent = try server.requests.dropFirst(before).map {
            try #require(try JSONValue.parse($0)["method"]?.stringValue)
        }
        #expect(sent.first == "tasks.done")
        #expect(sent.contains("tasks.needsMe"))
        let done = try #require(server.requests.first { $0.contains("tasks.done") })
        #expect(try JSONValue.parse(done)["params"]?["task"]?.stringValue == target.handle.rawValue)
    }
}

final class ClosedFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var value = false
    var isSet: Bool { lock.withLock { value } }
    func set() { lock.withLock { value = true } }
}
