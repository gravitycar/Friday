import Foundation
import Testing

final class ReplyGate: @unchecked Sendable {
    private let semaphore = DispatchSemaphore(value: 0)
    func open() { semaphore.signal() }
    func wait() { _ = semaphore.wait(timeout: .now() + 20) }
}

enum FixtureReply: Sendable {
    case fixture(String)
    case ok(JSONValue)
    case error(code: String, message: String, field: String?)
    case silent
    case gated(ReplyGate, JSONValue)
    case gatedError(ReplyGate, code: String, message: String)
}

struct RecordedRequest: Sendable {
    let method: String
    let params: JSONValue
}

final class FixtureRouter: @unchecked Sendable {
    private let lock = NSLock()
    private var queues: [String: [FixtureReply]]
    private var log: [RecordedRequest] = []

    init(_ table: [String: [FixtureReply]]) {
        queues = table
    }

    var handler: @Sendable (String) -> FakeReply {
        { [self] line in answer(line) }
    }

    var requests: [RecordedRequest] { lock.withLock { log } }
    var methods: [String] { requests.map(\.method) }

    func replace(_ method: String, with replies: [FixtureReply]) {
        lock.withLock { queues[method] = replies }
    }

    func params(of method: String) -> [JSONValue] {
        requests.filter { $0.method == method }.map(\.params)
    }

    func count(of method: String) -> Int {
        requests.filter { $0.method == method }.count
    }

    static func fixtureResponse(_ label: String) throws -> JSONValue {
        let url = RepoPaths.fixturesURL.appendingPathComponent(label)
        let value = try JSONValue.parse(Data(contentsOf: url))
        return try #require(value["response"])
    }

    static func fixtureResult(_ label: String) throws -> JSONValue {
        try #require(try fixtureResponse(label)["result"])
    }

    private func answer(_ line: String) -> FakeReply {
        guard let request = try? JSONValue.parse(line), let method = request["method"]?.stringValue,
            let rid = request["rid"]
        else {
            return .line(FakeEngineServer.engineError("unreadable request"))
        }
        let next: FixtureReply? = lock.withLock {
            log.append(RecordedRequest(method: method, params: request["params"] ?? .null))
            guard var queue = queues[method], !queue.isEmpty else { return nil }
            let head = queue.count > 1 ? queue.removeFirst() : queue[0]
            queues[method] = queue
            return head
        }
        guard let next else { return .line(FakeEngineServer.engineError("no route for \(method)")) }
        switch next {
        case .silent:
            return .silent
        case .gated(let gate, let result):
            gate.wait()
            return .line(Self.success(rid, result))
        case .gatedError(let gate, let code, let message):
            gate.wait()
            return .line(Self.failure(rid, code: code, message: message, field: nil))
        case .ok(let result):
            return .line(Self.success(rid, result))
        case .error(let code, let message, let field):
            return .line(Self.failure(rid, code: code, message: message, field: field))
        case .fixture(let label):
            guard let response = try? Self.fixtureResponse(label), case .object(var members) = response else {
                return .line(FakeEngineServer.engineError("bad fixture \(label)"))
            }
            members["rid"] = rid
            return .line(Self.encode(members))
        }
    }

    private static func failure(_ rid: JSONValue, code: String, message: String, field: String?) -> String {
        let error: JSONValue = .object([
            "code": .string(code), "message": .string(message), "field": field.map { .string($0) } ?? .null,
        ])
        return encode(["v": .number(1), "rid": rid, "ok": .bool(false), "error": error])
    }

    private static func success(_ rid: JSONValue, _ result: JSONValue) -> String {
        encode(["v": .number(1), "rid": rid, "ok": .bool(true), "result": result])
    }

    private static func encode(_ members: [String: JSONValue]) -> String {
        (try? JSONValue.object(members).data()).map { String(decoding: $0, as: UTF8.self) } ?? ""
    }
}

extension JSONValue {
    func replacing(_ key: String, with value: JSONValue) -> JSONValue {
        guard case .object(var members) = self else { return self }
        members[key] = value
        return .object(members)
    }

    func replacing(_ path: [String], with value: JSONValue) -> JSONValue {
        guard let first = path.first else { return value }
        let child = self[first] ?? .null
        return replacing(first, with: child.replacing(Array(path.dropFirst()), with: value))
    }
}
