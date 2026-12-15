import Foundation
import Testing

@testable import FridayKit

private struct LatentTransport: EngineTransport {
    let latency: Duration
    let reply: @Sendable (String) -> FakeReply

    func roundTrip(_ line: Data, timeout: Duration) async throws -> Data {
        if timeout < latency { throw TransportError.unreachable("timed out") }
        guard case .line(let text) = reply(String(decoding: line, as: UTF8.self)) else {
            throw TransportError.closedBeforeResponse
        }
        return Data(text.utf8)
    }
}

@MainActor
private struct Rig {
    let model: EngineControlsModel
    let loop: RefreshLoop
    let starter: FakeStarter

    init(client: EngineClient, starter: FakeStarter = FakeStarter()) {
        let loop = RefreshLoop()
        self.loop = loop
        self.starter = starter
        model = EngineControlsModel(
            perform: { control in
                switch control {
                case .pause: return try await client.call(Api.enginePause, EmptyParams())
                case .resume: return try await client.call(Api.engineResume, EmptyParams())
                case .stop: return try await client.call(Api.engineStop, EmptyParams())
                }
            }, starter: starter, refresh: loop)
    }

    func ticked(_ count: Int) async -> Bool {
        await settle { loop.tickCount >= count }
        return loop.tickCount >= count
    }
}

@MainActor
@Suite struct EngineControlsModelTests {
    private func replay() throws -> FakeEngineServer {
        let fixtures = try ContractFixtures.load().filter { $0.folder.hasPrefix("engine.") }
        return try FakeEngineServer(reply: FakeEngineServer.fixtureReplay(fixtures))
    }

    private func methods(_ server: FakeEngineServer) throws -> [String] {
        try server.requests.map { try #require(try JSONValue.parse($0)["method"]?.stringValue) }
    }

    private func deadClient() -> EngineClient {
        let path = FakeEngineServer.makePath()
        return EngineClient(transport: UnixSocketTransport(path: path), socketPath: path)
    }

    @Test(arguments: [(EngineControl.pause, "engine.pause"), (.resume, "engine.resume")])
    func aControlSendsItsOneRequestAndRefreshes(control: EngineControl, method: String) async throws {
        let server = try replay()
        let rig = Rig(client: fixtureClient(server))
        await rig.model.run(control)
        #expect(try methods(server) == [method])
        let request = try JSONValue.parse(try #require(server.requests.first))
        #expect(request["params"] == (try JSONValue.parse("{}")))
        #expect(rig.model.error == nil)
        #expect(rig.model.activity == nil)
        #expect(await rig.ticked(1))
    }

    @Test func tappingPauseRunsIt() async throws {
        let server = try replay()
        let rig = Rig(client: fixtureClient(server))
        rig.model.tap(.control(.pause))
        await settle { server.requests.count == 1 }
        #expect(try methods(server) == ["engine.pause"])
        #expect(await rig.ticked(1))
    }

    @Test func stopAsksFirstAndSendsNothing() async throws {
        let server = try replay()
        let rig = Rig(client: fixtureClient(server))
        rig.model.tap(.control(.stop))
        #expect(rig.model.confirmingStop)
        try await Task.sleep(for: .milliseconds(100))
        #expect(server.requests.isEmpty)
        #expect(rig.loop.tickCount == 0)
    }

    @Test func aConfirmedStopSendsEngineStop() async throws {
        let server = try replay()
        let rig = Rig(client: fixtureClient(server))
        rig.model.tap(.control(.stop))
        await rig.model.confirmStop()
        #expect(!rig.model.confirmingStop)
        #expect(try methods(server) == ["engine.stop"])
        #expect(rig.model.error == nil)
        #expect(await rig.ticked(1))
    }

    @Test func aCancelledStopSendsNothing() async throws {
        let server = try replay()
        let rig = Rig(client: fixtureClient(server))
        rig.model.tap(.control(.stop))
        rig.model.cancelStop()
        #expect(!rig.model.confirmingStop)
        try await Task.sleep(for: .milliseconds(100))
        #expect(server.requests.isEmpty)
        #expect(rig.model.activity == nil)
    }

    @Test func anEngineRefusalIsShownAsGivenAndTheBarStillRefreshes() async throws {
        let message = "The engine is stopped. Resume it first."
        let server = try FakeEngineServer(reply: { _ in
            .line(
                "{\"v\":1,\"rid\":null,\"ok\":false,\"error\":{\"code\":\"not_allowed\",\"message\":\"\(message)\",\"field\":null}}"
            )
        })
        let rig = Rig(client: fixtureClient(server))
        await rig.model.run(.pause)
        #expect(rig.model.error == message)
        #expect(rig.model.activity == nil)
        #expect(await rig.ticked(1))
    }

    @Test func anUnreachableEngineShowsTheFixedText() async {
        let rig = Rig(client: deadClient())
        await rig.model.run(.pause)
        #expect(rig.model.error == StatusText.controlUnreachable)
        #expect(await rig.ticked(1))
    }

    @Test func aSuccessfulControlClearsTheEarlierError() async throws {
        let server = try replay()
        let dead = Rig(client: deadClient())
        await dead.model.run(.pause)
        #expect(dead.model.error != nil)
        let rig = Rig(client: fixtureClient(server))
        await rig.model.run(.pause)
        #expect(rig.model.error == nil)
    }

    @Test func aBusyModelIgnoresAnotherControl() async throws {
        let hold = Hold()
        let calls = Recorder<EngineControl>()
        let status = try StatusFixtures.fixtureStatus("running")
        let loop = RefreshLoop()
        let model = EngineControlsModel(
            perform: { control in
                await calls.add(control)
                await hold.wait()
                return status
            }, starter: FakeStarter(), refresh: loop)
        model.tap(.control(.pause))
        await settle { await hold.arrivals == 1 }
        #expect(model.activity == .control(.pause))
        model.tap(.control(.pause))
        model.tap(.control(.resume))
        model.tap(.control(.stop))
        model.tap(.startEngine)
        #expect(!model.confirmingStop)
        await model.run(.resume)
        await hold.release()
        await settle { model.activity == nil }
        #expect(await calls.items == [.pause])
    }

    @Test func startEngineRunsTheStarterWhileShowingProgress() async throws {
        let hold = Hold()
        let starter = FakeStarter(hold: hold)
        let rig = Rig(client: deadClient(), starter: starter)
        rig.model.tap(.startEngine)
        await settle { starter.starts == 1 }
        #expect(rig.model.activity == .starting)
        rig.model.tap(.startEngine)
        await hold.release()
        await settle { rig.model.activity == nil }
        #expect(starter.starts == 1)
        #expect(rig.model.error == nil)
        #expect(await rig.ticked(1))
    }

    @Test func aFailedStartShowsItsMessageAndRefreshes() async {
        let starter = FakeStarter(failure: EngineStartError("boom"))
        let rig = Rig(client: deadClient(), starter: starter)
        await rig.model.startEngine()
        #expect(rig.model.error == "boom")
        #expect(rig.model.activity == nil)
        #expect(await rig.ticked(1))
    }

    @Test func aNewStartClearsTheEarlierError() async throws {
        let rig = Rig(client: deadClient(), starter: FakeStarter(failure: EngineStartError("boom")))
        await rig.model.startEngine()
        #expect(rig.model.error == "boom")
        let ok = Rig(client: deadClient())
        await ok.model.run(.pause)
        #expect(ok.model.error == StatusText.controlUnreachable)
        await ok.model.startEngine()
        #expect(ok.model.error == nil)
    }

    @Test func retryRefreshesWithoutAnyRequest() async throws {
        let server = try replay()
        let rig = Rig(client: fixtureClient(server))
        rig.model.tap(.retry)
        #expect(await rig.ticked(1))
        #expect(server.requests.isEmpty)
        #expect(rig.model.activity == nil)
    }

    @Test func stopTimeoutOutlastsTheEnginesStopWait() {
        #expect(Api.stopTimeout == .seconds(25))
        #expect(Api.engineStop.timeout == Api.stopTimeout)
        #expect(Api.engineStop.timeout > .seconds(15))
        #expect(Api.enginePause.timeout == Api.writeTimeout)
        #expect(Api.engineResume.timeout == Api.writeTimeout)
    }

    @Test func aStopThatTakesTwelveSecondsStillSucceeds() async throws {
        let fixtures = try ContractFixtures.load().filter { $0.folder.hasPrefix("engine.") }
        let transport = LatentTransport(latency: .seconds(12), reply: FakeEngineServer.fixtureReplay(fixtures))
        let client = EngineClient(transport: transport, socketPath: "/unused")
        let rig = Rig(client: client)
        rig.model.tap(.control(.stop))
        #expect(rig.model.confirmingStop)
        await rig.model.confirmStop()
        #expect(rig.model.error == nil)
        #expect(rig.model.activity == nil)
        #expect(await rig.ticked(1))
    }

    @Test func theSameDelayWouldTimeOutUnderTheOrdinaryWriteTimeout() async throws {
        let fixtures = try ContractFixtures.load().filter { $0.folder.hasPrefix("engine.") }
        let transport = LatentTransport(latency: .seconds(12), reply: FakeEngineServer.fixtureReplay(fixtures))
        let client = EngineClient(transport: transport, socketPath: "/unused")
        let rig = Rig(client: client)
        await rig.model.run(.pause)
        #expect(rig.model.error == StatusText.controlUnreachable)
    }

    @Test func theLiveInitUsesTheClientForEveryControl() async throws {
        let server = try replay()
        let model = EngineControlsModel(client: fixtureClient(server), refresh: RefreshLoop())
        await model.run(.pause)
        await model.run(.resume)
        await model.run(.stop)
        #expect(try methods(server) == ["engine.pause", "engine.resume", "engine.stop"])
        #expect(model.error == nil)
    }
}
