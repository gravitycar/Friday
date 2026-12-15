import Foundation
import Testing

@testable import FridayKit

enum DetailFixtures {
    static let parentFile = "tasks.get/parent-with-children.json"
    static let childFile = "tasks.get/bartleby-child.json"

    static func object(_ file: String) throws -> [String: Any] {
        let fixture = try #require(try ContractFixtures.load().first { $0.file == file })
        let result = try #require(fixture.response["result"])
        return try #require(try JSONSerialization.jsonObject(with: result.data()) as? [String: Any])
    }

    static func detail(_ file: String = parentFile, edit: (inout [String: Any]) -> Void = { _ in }) throws
        -> TaskDetail
    {
        var object = try object(file)
        edit(&object)
        return try ContractCoding.decoder().decode(
            TaskDetail.self, from: JSONSerialization.data(withJSONObject: object))
    }

    static func resultText(_ file: String) throws -> String {
        let fixture = try #require(try ContractFixtures.load().first { $0.file == file })
        return String(decoding: try #require(fixture.response["result"]).data(), as: UTF8.self)
    }

    static func errorMessage(_ file: String) throws -> String {
        let fixture = try #require(try ContractFixtures.load().first { $0.file == file })
        return try #require(fixture.response["error"]?["message"]?.stringValue)
    }

    static func row(
        _ index: Int = 0, actions: [String], refUrl: String? = "https://gitlab.com/metarouter/ion/-/merge_requests/1"
    ) throws -> TaskRow {
        let base = try RowBuilder.row(index, refUrl: refUrl)
        var object = try #require(
            try JSONSerialization.jsonObject(with: ContractCoding.encoder().encode(base)) as? [String: Any])
        object["actions"] = actions
        return try ContractCoding.decoder().decode(TaskRow.self, from: JSONSerialization.data(withJSONObject: object))
    }
}

enum ScriptedReply: Sendable {
    case ok(String)
    case refused(code: String, message: String)
}

func scriptedServer(
    _ handler: @escaping @Sendable (_ method: String, _ task: String?) -> ScriptedReply
) throws -> FakeEngineServer {
    try FakeEngineServer(reply: { line in
        guard let request = try? JSONValue.parse(line), let method = request["method"]?.stringValue,
            let rid = request["rid"]?.stringValue
        else { return .line(FakeEngineServer.engineError("unreadable request")) }
        let task = request["params"]?["task"]?.stringValue
        switch handler(method, task) {
        case .ok(let result):
            return .line("{\"v\":1,\"rid\":\"\(rid)\",\"ok\":true,\"result\":\(result)}")
        case .refused(let code, let message):
            return .line(
                "{\"v\":1,\"rid\":\"\(rid)\",\"ok\":false,\"error\":{\"code\":\"\(code)\",\"message\":\"\(message)\",\"field\":null}}"
            )
        }
    })
}

func deadClient() -> EngineClient {
    let path = FileManager.default.temporaryDirectory.appendingPathComponent("dead-\(UUID().uuidString.prefix(8)).sock")
        .path
    return EngineClient(transport: UnixSocketTransport(path: path), socketPath: path)
}

final class FakeTerminal: TerminalOpening, @unchecked Sendable {
    private let lock = NSLock()
    private var commands: [String] = []
    private let failure: (any Error)?

    init(failure: (any Error)? = nil) { self.failure = failure }

    var opened: [String] { lock.withLock { commands } }

    func open(_ command: String) async throws {
        lock.withLock { commands.append(command) }
        if let failure { throw failure }
    }
}

final class FakeOpener: URLOpening, @unchecked Sendable {
    private let lock = NSLock()
    private var targets: [OpenTarget] = []
    private let failure: OpenError?

    init(failure: OpenError? = nil) { self.failure = failure }

    var opened: [OpenTarget] { lock.withLock { targets } }

    @MainActor func open(_ target: OpenTarget) throws {
        lock.withLock { targets.append(target) }
        if let failure { throw failure }
    }
}
