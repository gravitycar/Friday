import Foundation
import Testing

@testable import FridayKit

@Suite struct EngineClientTests {
    private func client(_ server: FakeEngineServer, rid: String = "r-1") -> EngineClient {
        EngineClient(transport: UnixSocketTransport(path: server.path), socketPath: server.path, makeRid: { rid })
    }

    @Test func typedCallReturnsTheDetail() async throws {
        let fixtures = try ContractFixtures.load()
        let server = try FakeEngineServer(reply: FakeEngineServer.fixtureReplay(fixtures))
        defer { server.stop() }
        let handle = try TaskHandle("tk_mc5ty2bn6kqw3zda")
        let detail = try await client(server).call(Api.tasksGet, TaskRef(task: handle))
        #expect(detail.task.name == "MR Comments ion!4702, review threads")
    }

    @Test func engineRefusalIsAnApiError() async throws {
        let fixtures = try ContractFixtures.load()
        let refusal = try #require(fixtures.first { $0.folder == "tasks.approve" && !$0.isSuccess })
        let handle = try ContractCoding.decoder().decode(TaskRef.self, from: try #require(refusal.params).data())
        let server = try FakeEngineServer(reply: FakeEngineServer.fixtureReplay(fixtures))
        defer { server.stop() }
        do {
            _ = try await client(server).call(Api.tasksApprove, handle)
            Issue.record("expected a throw")
        } catch let error as EngineClientError {
            guard case .api(let api) = error else {
                Issue.record("wrong error \(error)")
                return
            }
            #expect(api.code == .notAllowed)
        }
    }

    @Test func requestOnTheWireIsSnakeCase() async throws {
        let server = try FakeEngineServer { _ in .close }
        defer { server.stop() }
        _ = try? await client(server, rid: "rid-7").call(Api.jobsSetField, .budgetUsd(.reviews, 5))
        let line = try #require(server.requests.first)
        #expect(
            line
                == "{\"method\":\"jobs.setField\",\"params\":{\"field\":\"budget_usd\",\"job\":\"reviews\",\"value\":5},\"rid\":\"rid-7\",\"v\":1}"
        )
    }

    @Test func wrongRidIsAProtocolViolation() async throws {
        let server = try FakeEngineServer { _ in
            .line("{\"v\":1,\"rid\":\"other\",\"ok\":true,\"result\":{\"items\":[]}}")
        }
        defer { server.stop() }
        await #expect(throws: EngineClientError.self) {
            _ = try await client(server).call(Api.tasksNeedsMe, EmptyParams())
        }
    }

    @Test func offContractResultNamesTheMethod() async throws {
        let server = try FakeEngineServer { _ in .line("{\"v\":1,\"rid\":\"r-1\",\"ok\":true,\"result\":{}}") }
        defer { server.stop() }
        do {
            _ = try await client(server).call(Api.engineStatus, EmptyParams())
            Issue.record("expected a throw")
        } catch let error as EngineClientError {
            guard case .protocolViolation(let text) = error else {
                Issue.record("wrong error \(error)")
                return
            }
            #expect(text.contains("engine.status"))
        }
    }

    @Test func errorWithNullRidIsAnApiError() async throws {
        let server = try FakeEngineServer { _ in .line(FakeEngineServer.engineError("boom")) }
        defer { server.stop() }
        do {
            _ = try await client(server).call(Api.engineStatus, EmptyParams())
            Issue.record("expected a throw")
        } catch let error as EngineClientError {
            #expect(error == .api(ApiError(code: .engineError, message: "boom")))
        }
    }

    @Test func errorReplyWithoutRidKeyIsAProtocolViolation() async throws {
        let server = try FakeEngineServer { _ in
            .line("{\"v\":1,\"ok\":false,\"error\":{\"code\":\"engine_error\",\"message\":\"boom\",\"field\":null}}")
        }
        defer { server.stop() }
        do {
            _ = try await client(server).call(Api.engineStatus, EmptyParams())
            Issue.record("expected a throw")
        } catch let error as EngineClientError {
            guard case .protocolViolation = error else {
                Issue.record("wrong error \(error)")
                return
            }
        }
    }

    @Test func missingSocketIsUnreachable() async {
        let path = FakeEngineServer.makePath()
        let client = EngineClient(transport: UnixSocketTransport(path: path), socketPath: path)
        do {
            _ = try await client.call(Api.engineStatus, EmptyParams())
            Issue.record("expected a throw")
        } catch let error as EngineClientError {
            guard case .unreachable(let socketPath, _) = error else {
                Issue.record("wrong error \(error)")
                return
            }
            #expect(socketPath == path)
        } catch {
            Issue.record("wrong error \(error)")
        }
    }

    @Test func wrongVersionIsAProtocolViolation() async throws {
        let server = try FakeEngineServer { _ in
            .line("{\"v\":2,\"rid\":\"r-1\",\"ok\":true,\"result\":{\"items\":[]}}")
        }
        defer { server.stop() }
        do {
            _ = try await client(server).call(Api.tasksNeedsMe, EmptyParams())
            Issue.record("expected a throw")
        } catch let error as EngineClientError {
            guard case .protocolViolation(let text) = error else {
                Issue.record("wrong error \(error)")
                return
            }
            #expect(text.contains("version 2"))
        }
    }

    @Test func wrongRidOnAnErrorIsAProtocolViolation() async throws {
        let server = try FakeEngineServer { _ in
            .line(
                "{\"v\":1,\"rid\":\"other\",\"ok\":false,\"error\":{\"code\":\"not_found\",\"message\":\"x\",\"field\":null}}"
            )
        }
        defer { server.stop() }
        do {
            _ = try await client(server).call(Api.engineStatus, EmptyParams())
            Issue.record("expected a throw")
        } catch let error as EngineClientError {
            guard case .protocolViolation = error else {
                Issue.record("wrong error \(error)")
                return
            }
        }
    }

    @Test func everyErrorCodeMapsToAnApiError() async throws {
        for code in [
            "bad_request", "unsupported_version", "unknown_method", "not_found", "not_allowed", "invalid_value",
            "engine_error",
        ] {
            let server = try FakeEngineServer { _ in
                .line(
                    "{\"v\":1,\"rid\":\"r-1\",\"ok\":false,\"error\":{\"code\":\"\(code)\",\"message\":\"m \(code)\",\"field\":\"f\"}}"
                )
            }
            defer { server.stop() }
            do {
                _ = try await client(server).call(Api.engineStatus, EmptyParams())
                Issue.record("expected a throw for \(code)")
            } catch let error as EngineClientError {
                guard case .api(let api) = error else {
                    Issue.record("wrong error \(error)")
                    continue
                }
                #expect(api.code.rawValue == code)
                #expect(api.message == "m \(code)")
                #expect(api.field == "f")
            }
        }
    }

    @Test func offContractResultNamesTheMissingKey() async throws {
        let server = try FakeEngineServer { _ in .line("{\"v\":1,\"rid\":\"r-1\",\"ok\":true,\"result\":{}}") }
        defer { server.stop() }
        do {
            _ = try await client(server).call(Api.engineStatus, EmptyParams())
            Issue.record("expected a throw")
        } catch let error as EngineClientError {
            guard case .protocolViolation(let text) = error else {
                Issue.record("wrong error \(error)")
                return
            }
            #expect(text.contains("api_version") || text.contains("apiVersion"))
        }
    }

    @Test func closedConnectionIsUnreachable() async throws {
        let server = try FakeEngineServer { _ in .close }
        defer { server.stop() }
        do {
            _ = try await client(server).call(Api.engineStatus, EmptyParams())
            Issue.record("expected a throw")
        } catch let error as EngineClientError {
            guard case .unreachable(let path, _) = error else {
                Issue.record("wrong error \(error)")
                return
            }
            #expect(path == server.path)
        }
    }

    @Test func concurrentCallsUseTheirOwnConnections() async throws {
        let server = try FakeEngineServer { line in
            let rid = (try? JSONValue.parse(line))?["rid"]?.stringValue ?? ""
            return .line("{\"v\":1,\"rid\":\"\(rid)\",\"ok\":true,\"result\":{\"items\":[]}}")
        }
        defer { server.stop() }
        let counter = EngineClient(
            transport: UnixSocketTransport(path: server.path), socketPath: server.path,
            makeRid: { UUID().uuidString })
        async let first = counter.call(Api.tasksNeedsMe, EmptyParams())
        async let second = counter.call(Api.tasksNeedsMe, EmptyParams())
        let (a, b) = try await (first, second)
        #expect(a.items.isEmpty && b.items.isEmpty)
        #expect(server.requests.count == 2)
    }
}
