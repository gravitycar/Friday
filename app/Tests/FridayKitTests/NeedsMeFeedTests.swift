import Foundation
import Testing

@testable import FridayKit

@MainActor
@Suite struct NeedsMeFeedTests {
    private func server(_ file: String) throws -> FakeEngineServer {
        let fixtures = try ContractFixtures.load().filter { $0.folder != "tasks.needsMe" || $0.file.hasSuffix(file) }
        return try FakeEngineServer(reply: FakeEngineServer.fixtureReplay(fixtures))
    }

    @Test func listsTheEnginesItemsInOrder() async throws {
        let server = try server("three-items.json")
        defer { server.stop() }
        let feed = NeedsMeFeed(client: fixtureClient(server))
        await feed.refresh()
        let expected = try fixtureRows(folder: "tasks.needsMe", file: "three-items.json").map(\.name)
        guard case .loaded(let rows) = feed.state else {
            Issue.record("not loaded: \(feed.state)")
            return
        }
        #expect(rows.map(\.name) == expected)
        #expect(rows.count == 3)
    }

    @Test func emptyListGivesTheEmptyMessage() async throws {
        let server = try server("empty.json")
        defer { server.stop() }
        let feed = NeedsMeFeed(client: fixtureClient(server))
        await feed.refresh()
        #expect(
            TabContent.make(feed.state, tab: .needsMe) == .empty(message: "Nothing needs you right now."))
    }

    @Test func sendsTheMethodWithNoParams() async throws {
        let server = try server("three-items.json")
        defer { server.stop() }
        await NeedsMeFeed(client: fixtureClient(server)).refresh()
        let line = try #require(server.requests.first)
        let request = try JSONValue.parse(line)
        #expect(request["method"]?.stringValue == "tasks.needsMe")
        #expect(request["params"] == .object([:]))
    }

    @Test func startsLoading() {
        let feed = NeedsMeFeed(fetch: { try RowBuilder.taskList([]) })
        #expect(feed.state == .loading)
    }

    @Test func cancellationKeepsTheLoadedList() async throws {
        let script = Script<TaskList>(.success(try RowBuilder.taskList(try RowBuilder.rows(2))))
        let feed = NeedsMeFeed(fetch: { try await script.run() })
        await feed.refresh()
        await script.set(.failure(CancellationError()))
        await feed.refresh()
        guard case .loaded(let rows) = feed.state else {
            Issue.record("lost the list: \(feed.state)")
            return
        }
        #expect(rows.count == 2)
    }

    @Test func lostEngineReplacesTheLoadedList() async throws {
        let script = Script<TaskList>(.success(try RowBuilder.taskList(try RowBuilder.rows(2))))
        let feed = NeedsMeFeed(fetch: { try await script.run() })
        await feed.refresh()
        await script.set(.failure(EngineClientError.unreachable(socketPath: "s", reason: "down")))
        await feed.refresh()
        #expect(feed.state == .unreachable)
    }

    @Test func engineRefusalShowsItsMessage() async {
        let feed = NeedsMeFeed(fetch: {
            throw EngineClientError.api(ApiError(code: .engineError, message: "Store is locked."))
        })
        await feed.refresh()
        #expect(feed.state == .failed("Store is locked."))
    }
}
