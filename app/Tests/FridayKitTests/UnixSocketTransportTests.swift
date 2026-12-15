import Foundation
import Testing

@testable import FridayKit

@Suite struct UnixSocketTransportTests {
    private func roundTrip(_ server: FakeEngineServer, timeout: Duration = .seconds(2)) async throws -> Data {
        try await UnixSocketTransport(path: server.path).roundTrip(Data("{}".utf8), timeout: timeout)
    }

    @Test func oneExchange() async throws {
        let server = try FakeEngineServer { _ in .line("{\"a\":1}") }
        defer { server.stop() }
        #expect(try await roundTrip(server) == Data("{\"a\":1}".utf8))
        #expect(server.requests == ["{}"])
    }

    @Test func missingSocketFileIsUnreachable() async {
        let transport = UnixSocketTransport(path: FakeEngineServer.makePath())
        await #expect(throws: TransportError.self) {
            _ = try await transport.roundTrip(Data("{}".utf8), timeout: .seconds(1))
        }
    }

    @Test func silentServerTimesOut() async throws {
        let server = try FakeEngineServer { _ in .silent }
        defer { server.stop() }
        do {
            _ = try await roundTrip(server, timeout: .milliseconds(200))
            Issue.record("expected a throw")
        } catch let error as TransportError {
            guard case .unreachable(let reason) = error else {
                Issue.record("wrong error \(error)")
                return
            }
            #expect(reason.contains("no answer"))
        }
    }

    @Test func closedWithoutAnswer() async throws {
        let server = try FakeEngineServer { _ in .close }
        defer { server.stop() }
        await #expect(throws: TransportError.closedBeforeResponse) { _ = try await roundTrip(server) }
    }

    @Test func replyInPiecesIsJoined() async throws {
        let pieces = [Data("{\"a\"".utf8), Data(":1}\n".utf8)]
        let server = try FakeEngineServer { _ in .raw(pieces, gap: .milliseconds(50)) }
        defer { server.stop() }
        #expect(try await roundTrip(server) == Data("{\"a\":1}".utf8))
    }

    @Test func splitMultibyteCharacterIsKept() async throws {
        let bytes = Array("{\"a\":\"é\"}\n".utf8)
        let cut = try #require(bytes.firstIndex(of: 0xC3)) + 1
        let pieces = [Data(bytes[0..<cut]), Data(bytes[cut...])]
        let server = try FakeEngineServer { _ in .raw(pieces, gap: .milliseconds(50)) }
        defer { server.stop() }
        let reply = try await roundTrip(server)
        #expect(String(decoding: reply, as: UTF8.self) == "{\"a\":\"é\"}")
    }

    @Test func overTheLimitIsTooLarge() async throws {
        let big = Data(repeating: 0x61, count: UnixSocketTransport.maxMessageBytes + 1)
        let server = try FakeEngineServer { _ in .raw([big], gap: .zero) }
        defer { server.stop() }
        await #expect(throws: TransportError.tooLarge) { _ = try await roundTrip(server, timeout: .seconds(5)) }
    }

    @Test func twoLinesAreRejected() async throws {
        let server = try FakeEngineServer { _ in .raw([Data("{}\n{}\n".utf8)], gap: .zero) }
        defer { server.stop() }
        await #expect(throws: TransportError.extraData) { _ = try await roundTrip(server) }
    }

    @Test func cancelledCallerThrowsCancellation() async throws {
        let server = try FakeEngineServer { _ in .silent }
        defer { server.stop() }
        let task = Task { try await roundTrip(server, timeout: .seconds(5)) }
        try await Task.sleep(for: .milliseconds(100))
        task.cancel()
        await #expect(throws: CancellationError.self) { _ = try await task.value }
    }

    @Test func staleSocketFileIsUnreachable() async throws {
        let server = try FakeEngineServer { _ in .line("{}") }
        server.stop(removeFile: false)
        defer { unlink(server.path) }
        await #expect(throws: TransportError.self) { _ = try await roundTrip(server, timeout: .seconds(2)) }
    }

    @Test func timeoutClosesTheConnection() async throws {
        let server = try FakeEngineServer { _ in .silent }
        defer { server.stop() }
        _ = try? await roundTrip(server, timeout: .milliseconds(200))
        for _ in 0..<50 where server.openConnections > 0 { try await Task.sleep(for: .milliseconds(20)) }
        #expect(server.openConnections == 0)
    }

    @Test func cancellationClosesTheConnection() async throws {
        let server = try FakeEngineServer { _ in .silent }
        defer { server.stop() }
        let task = Task { try await roundTrip(server, timeout: .seconds(5)) }
        try await Task.sleep(for: .milliseconds(100))
        task.cancel()
        _ = try? await task.value
        for _ in 0..<50 where server.openConnections > 0 { try await Task.sleep(for: .milliseconds(20)) }
        #expect(server.openConnections == 0)
    }

    @Test func fourMebibyteReplyIsDelivered() async throws {
        let big = Data(repeating: 0x61, count: UnixSocketTransport.maxMessageBytes - 1) + Data([0x0A])
        let server = try FakeEngineServer { _ in .raw([big], gap: .zero) }
        defer { server.stop() }
        let reply = try await roundTrip(server, timeout: .seconds(10))
        #expect(reply.count == UnixSocketTransport.maxMessageBytes - 1)
    }

    @Test func largeReplyInManyPiecesIsDelivered() async throws {
        let piece = Data(repeating: 0x61, count: 512 * 1024)
        let pieces = Array(repeating: piece, count: 6) + [Data("\n".utf8)]
        let server = try FakeEngineServer { _ in .raw(pieces, gap: .zero) }
        defer { server.stop() }
        let reply = try await roundTrip(server, timeout: .seconds(10))
        #expect(reply.count == 6 * 512 * 1024)
    }
}
