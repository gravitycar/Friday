import Foundation
import Testing

@testable import FridayKit

@MainActor
@Suite struct TaskDetailFeedTests {
    private static let parent = "tk_mc5ty2bn6kqw3zda"
    private static let child = "tk_fx7ka3pm4wre2cyb"

    private func fixtureServer() throws -> FakeEngineServer {
        let fixtures = try ContractFixtures.load().filter { $0.folder == "tasks.get" }
        return try FakeEngineServer(reply: FakeEngineServer.fixtureReplay(fixtures))
    }

    @Test func nothingSelectedMakesNoRequest() async throws {
        let server = try fixtureServer()
        let feed = TaskDetailFeed(client: fixtureClient(server))
        await feed.show(nil)
        await feed.refresh()
        #expect(server.requests.isEmpty)
        #expect(DetailContent.make(handle: feed.handle, state: feed.state) == .nothingSelected)
    }

    @Test func selectingLoadsOnlyThatItem() async throws {
        let server = try fixtureServer()
        let feed = TaskDetailFeed(client: fixtureClient(server))
        await feed.show(try TaskHandle(Self.parent))
        #expect(server.requests.count == 1)
        let request = try JSONValue.parse(try #require(server.requests.first))
        #expect(request["method"]?.stringValue == "tasks.get")
        #expect(request["params"]?["task"]?.stringValue == Self.parent)
        guard case .detail(let shown) = DetailContent.make(handle: feed.handle, state: feed.state) else {
            Issue.record("expected a detail")
            return
        }
        #expect(shown.row.name == "MR Comments ion!4702, review threads")
    }

    @Test func showingProgressWhileTheFetchIsInFlight() async throws {
        let hold = Hold()
        let feed = TaskDetailFeed(fetch: { _ in
            await hold.wait()
            return try DetailFixtures.detail()
        })
        let handle = try TaskHandle(Self.parent)
        let task = Task { await feed.show(handle) }
        await settle { await hold.arrivals == 1 }
        #expect(DetailContent.make(handle: feed.handle, state: feed.state) == .progress)
        await hold.release()
        await task.value
        guard case .detail = DetailContent.make(handle: feed.handle, state: feed.state) else {
            Issue.record("expected a detail")
            return
        }
    }

    @Test func notFoundShowsTheEnginesMessage() async throws {
        let server = try fixtureServer()
        let feed = TaskDetailFeed(client: fixtureClient(server))
        await feed.show(try TaskHandle("tk_zz2zz2zz2zz2zz2z"))
        let message = try DetailFixtures.errorMessage("tasks.get/not-found.json")
        #expect(DetailContent.make(handle: feed.handle, state: feed.state) == .failure(message: message))
    }

    @Test func unreachableEngine() async throws {
        let feed = TaskDetailFeed(client: deadClient())
        await feed.show(try TaskHandle(Self.parent))
        #expect(DetailContent.make(handle: feed.handle, state: feed.state) == .engineNotRunning)
    }

    @Test func contentMapsEveryState() throws {
        let handle = try TaskHandle(Self.parent)
        let detail = try DetailFixtures.detail()
        #expect(DetailContent.make(handle: nil, state: .loaded(detail)) == .nothingSelected)
        #expect(DetailContent.make(handle: handle, state: .loading) == .progress)
        #expect(DetailContent.make(handle: handle, state: .unreachable) == .engineNotRunning)
        #expect(
            DetailContent.make(handle: handle, state: .failed("No such task.")) == .failure(message: "No such task."))
        #expect(DetailContent.make(handle: handle, state: .loaded(detail)) == .detail(TaskDetailDisplay(detail)))
    }

    @Test func refreshWithoutSelectionFetchesNothing() async {
        let script = Script<TaskDetail>(.failure(CancellationError()))
        let feed = TaskDetailFeed(fetch: { _ in try await script.run() })
        await feed.refresh()
        #expect(await script.calls == 0)
    }

    @Test func sameHandleIsFetchedOnce() async throws {
        let script = Script<TaskDetail>(.success(try DetailFixtures.detail()))
        let feed = TaskDetailFeed(fetch: { _ in try await script.run() })
        let handle = try TaskHandle(Self.parent)
        await feed.show(handle)
        await feed.show(handle)
        #expect(await script.calls == 1)
    }

    @Test func clearingTheSelectionStopsFetching() async throws {
        let script = Script<TaskDetail>(.success(try DetailFixtures.detail()))
        let feed = TaskDetailFeed(fetch: { _ in try await script.run() })
        await feed.show(try TaskHandle(Self.parent))
        await feed.show(nil)
        await feed.refresh()
        #expect(await script.calls == 1)
        #expect(feed.handle == nil)
    }

    @Test func staleResultIsDropped() async throws {
        let holdA = Hold()
        let holdB = Hold()
        let a = try TaskHandle(Self.parent)
        let b = try TaskHandle(Self.child)
        let feed = TaskDetailFeed(fetch: { handle in
            if handle == a {
                await holdA.wait()
                return try DetailFixtures.detail(DetailFixtures.parentFile)
            }
            await holdB.wait()
            return try DetailFixtures.detail(DetailFixtures.childFile)
        })
        let first = Task { await feed.show(a) }
        await settle { await holdA.arrivals == 1 }
        let second = Task { await feed.show(b) }
        await settle { await holdB.arrivals == 1 }
        await holdA.release()
        await first.value
        #expect(feed.handle == b)
        #expect(feed.state == .loading)
        await holdB.release()
        await second.value
        guard case .loaded(let detail) = feed.state else {
            Issue.record("expected the second item")
            return
        }
        #expect(detail.task.handle == b)
    }

    @Test func tickRefreshesTheSelectedDetail() async throws {
        let box = Script<TaskDetail>(.success(try DetailFixtures.detail()))
        let feed = TaskDetailFeed(fetch: { _ in try await box.run() })
        let loop = RefreshLoop()
        loop.add { await feed.refresh() }
        await feed.show(try TaskHandle(Self.parent))
        await box.set(.success(try DetailFixtures.detail { $0["notes"] = "Newer notes." }))
        loop.refreshNow()
        await settle { await box.calls == 2 && feed.state != .loading }
        await settle {
            if case .loaded(let detail) = feed.state { return detail.notes == "Newer notes." }
            return false
        }
        guard case .loaded(let detail) = feed.state else {
            Issue.record("expected a detail")
            return
        }
        #expect(detail.notes == "Newer notes.")
    }

    @Test func failedRefreshKeepsNothingStale() async throws {
        let script = Script<TaskDetail>(.success(try DetailFixtures.detail()))
        let feed = TaskDetailFeed(fetch: { _ in try await script.run() })
        await feed.show(try TaskHandle(Self.parent))
        await script.set(.failure(EngineClientError.unreachable(socketPath: "s", reason: "down")))
        await feed.refresh()
        #expect(feed.state == .unreachable)
    }

    @Test func cancelledRefreshDoesNotReplaceALoadedDetail() async throws {
        let script = Script<TaskDetail>(.success(try DetailFixtures.detail()))
        let feed = TaskDetailFeed(fetch: { _ in try await script.run() })
        await feed.show(try TaskHandle(Self.parent))
        await script.set(.failure(CancellationError()))
        await feed.refresh()
        guard case .loaded = feed.state else {
            Issue.record("loaded detail was replaced")
            return
        }
    }
}
