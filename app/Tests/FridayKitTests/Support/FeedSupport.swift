import Foundation
import Testing

@testable import FridayKit

enum RowBuilder {
    static func handle(_ index: Int) -> String {
        let letters = Array("abcdefghijklmnopqrstuvwxyz")
        return "tk_aaaaaaaaaaaaaa" + String(letters[index / 26 % 26]) + String(letters[index % 26])
    }

    static func row(
        _ index: Int = 0,
        name: String? = nil,
        ref: String = "metarouter/ion!1",
        refUrl: String? = "https://gitlab.com/metarouter/ion/-/merge_requests/1",
        notes: String = "",
        updatedAt: String = "2026-12-13T15:04:05.123Z"
    ) throws -> TaskRow {
        let object: [String: Any?] = [
            "handle": handle(index),
            "name": name ?? "Item \(index)",
            "job": "reviews",
            "job_name": "Reviews",
            "ref": ref,
            "ref_url": refUrl,
            "status": "needs feedback",
            "created_by": "job",
            "awaiting_approval": false,
            "updated_at": updatedAt,
            "notes_first_line": notes,
            "actions": ["done", "dismiss"],
        ]
        let data = try JSONSerialization.data(withJSONObject: object.mapValues { $0 ?? NSNull() })
        return try ContractCoding.decoder().decode(TaskRow.self, from: data)
    }

    static func rows(_ count: Int) throws -> [TaskRow] {
        try (0..<count).map { try row($0) }
    }

    static func handledList(_ rows: [TaskRow], search: String? = nil) throws -> HandledList {
        let object: [String: Any] = [
            "from": "2026-12-07T16:00:00.000Z",
            "to": "2026-12-14T16:00:00.000Z",
            "search": search ?? NSNull(),
            "items": try rows.map { try JSONSerialization.jsonObject(with: ContractCoding.encoder().encode($0)) },
        ]
        return try ContractCoding.decoder().decode(
            HandledList.self, from: JSONSerialization.data(withJSONObject: object))
    }

    static func taskList(_ rows: [TaskRow]) throws -> TaskList {
        let object: [String: Any] = [
            "items": try rows.map { try JSONSerialization.jsonObject(with: ContractCoding.encoder().encode($0)) }
        ]
        return try ContractCoding.decoder().decode(TaskList.self, from: JSONSerialization.data(withJSONObject: object))
    }
}

actor Hold {
    private var waiting: [CheckedContinuation<Void, Never>] = []
    private var credits = 0
    private(set) var arrivals = 0

    func wait() async {
        arrivals += 1
        if credits > 0 {
            credits -= 1
            return
        }
        await withCheckedContinuation { waiting.append($0) }
    }

    func release() {
        if waiting.isEmpty { credits += 1 } else { waiting.removeFirst().resume() }
    }
}

actor Script<Output: Sendable> {
    private var result: Result<Output, any Error>
    private(set) var calls = 0

    init(_ result: Result<Output, any Error>) { self.result = result }

    func set(_ next: Result<Output, any Error>) { result = next }

    func run() throws -> Output {
        calls += 1
        return try result.get()
    }
}

actor Recorder<Item: Sendable> {
    private(set) var items: [Item] = []
    func add(_ item: Item) { items.append(item) }
}

@MainActor
func settle(_ condition: () async -> Bool) async {
    for _ in 0..<300 {
        if await condition() { return }
        try? await Task.sleep(for: .milliseconds(10))
    }
}

func fixtureClient(_ server: FakeEngineServer) -> EngineClient {
    EngineClient(transport: UnixSocketTransport(path: server.path), socketPath: server.path)
}

func losAngeles() -> Calendar {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = TimeZone(identifier: "America/Los_Angeles")!
    return calendar
}

func fixtureRows(folder: String, file: String? = nil) throws -> [TaskRow] {
    let fixtures = try ContractFixtures.load().filter { $0.folder == folder && $0.isSuccess }
    var rows: [TaskRow] = []
    for fixture in fixtures where file == nil || fixture.file.hasSuffix(file!) {
        let result = try #require(fixture.response["result"])
        let decoder = ContractCoding.decoder()
        switch folder {
        case "tasks.needsMe": rows += try decoder.decode(TaskList.self, from: result.data()).items
        case "tasks.handled": rows += try decoder.decode(HandledList.self, from: result.data()).items
        case "tasks.get": rows.append(try decoder.decode(TaskDetail.self, from: result.data()).task)
        default: rows.append(try decoder.decode(TaskRow.self, from: result.data()))
        }
    }
    return rows
}
