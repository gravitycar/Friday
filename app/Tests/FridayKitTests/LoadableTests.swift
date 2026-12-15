import Foundation
import Testing

@testable import FridayKit

@Suite struct LoadableTests {
    @Test func unreachableMapsToUnreachable() async {
        let result = await Loadable<Int>.capture { throw EngineClientError.unreachable(socketPath: "/x", reason: "no") }
        #expect(result == .unreachable)
    }

    @Test func apiErrorKeepsTheEngineMessage() async {
        let result = await Loadable<Int>.capture {
            throw EngineClientError.api(ApiError(code: .notAllowed, message: "Not now."))
        }
        #expect(result == .failed("Not now."))
    }

    @Test func protocolViolationIsExplained() async {
        let result = await Loadable<Int>.capture { throw EngineClientError.protocolViolation("engine.status: state") }
        guard case .failed(let message) = result else {
            Issue.record("expected failed")
            return
        }
        #expect(message.hasPrefix("Friday could not read the engine's answer"))
    }

    @Test func successIsLoaded() async {
        let result = await Loadable<Int>.capture { 7 }
        #expect(result == .loaded(7))
    }

    @Test func cancellationMapsToLoading() async {
        let result = await Loadable<Int>.capture { throw CancellationError() }
        #expect(result == .loading)
    }

    @Test func configurationProblemIsShownAsGiven() async {
        let result = await Loadable<Int>.capture {
            throw EngineClientError.configuration("FRIDAY_ROOT must be absolute")
        }
        #expect(result == .failed("FRIDAY_ROOT must be absolute"))
    }

    @Test func unknownErrorIsFailed() async {
        struct Odd: Error {}
        let result = await Loadable<Int>.capture { throw Odd() }
        guard case .failed = result else {
            Issue.record("expected failed")
            return
        }
    }

    @MainActor
    @Test func feedKeepsAGoodStatusWhenARefreshIsCancelled() async throws {
        let fixtures = try ContractFixtures.load()
        let replay = FakeEngineServer.fixtureReplay(fixtures)
        let silent = SilentSwitch()
        let server = try FakeEngineServer { line in silent.on ? .silent : replay(line) }
        defer { server.stop() }
        let feed = EngineFeed(
            client: EngineClient(
                transport: UnixSocketTransport(path: server.path), socketPath: server.path, makeRid: { "r-1" }))
        await feed.refresh()
        guard case .loaded(let good) = feed.status else {
            Issue.record("expected loaded, got \(feed.status)")
            return
        }
        silent.on = true
        let task = Task { await feed.refresh() }
        try await Task.sleep(for: .milliseconds(150))
        task.cancel()
        await task.value
        #expect(feed.status == .loaded(good))
    }

    @MainActor
    @Test func feedReportsUnreachableWhenNoEngineRuns() async {
        let path = FakeEngineServer.makePath()
        let feed = EngineFeed(client: EngineClient(transport: UnixSocketTransport(path: path), socketPath: path))
        await feed.refresh()
        #expect(feed.status == .unreachable)
    }
}

private final class SilentSwitch: @unchecked Sendable {
    private let lock = NSLock()
    private var value = false
    var on: Bool {
        get { lock.withLock { value } }
        set { lock.withLock { value = newValue } }
    }
}
