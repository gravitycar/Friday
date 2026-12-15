import Foundation
import Testing

@testable import FridayKit

enum StatusFixtures {
    static func status(
        state: String, controls: [String], until: String? = nil, needsMe: Int = 0
    ) throws -> EngineStatus {
        let object: [String: Any] = [
            "api_version": 1,
            "engine_version": "0.1.0",
            "state": state,
            "usage_paused_until": until ?? NSNull(),
            "controls": controls,
            "needs_me_count": needsMe,
            "running": ["mac": 0, "bartleby": 0],
        ]
        return try ContractCoding.decoder().decode(
            EngineStatus.self, from: JSONSerialization.data(withJSONObject: object))
    }

    static func fixtureStatus(_ file: String) throws -> EngineStatus {
        let fixture = try #require(
            try ContractFixtures.load().first { $0.file == "engine.status/\(file).json" })
        let result = try #require(fixture.response["result"])
        return try ContractCoding.decoder().decode(EngineStatus.self, from: result.data())
    }

    static func handle(_ index: Int) -> TaskHandle {
        let alphabet = Array("abcdefghijklmnopqrstuvwxyz234567")
        var value = index
        var tail = ""
        for _ in 0..<4 {
            tail = String(alphabet[value % 32]) + tail
            value /= 32
        }
        return try! TaskHandle("tk_bbbbbbbbbbbb" + tail)
    }
}

@MainActor
final class RecordingDock: DockSignaling {
    var badges: [Int?] = []
    var bounces = 0
    var sounds = 0
    func setBadge(_ count: Int?) { badges.append(count) }
    func bounceOnce() { bounces += 1 }
    func playSound() { sounds += 1 }
}

@MainActor
final class MemoryStore: SeenItemStore {
    var handles: [TaskHandle] = []
    var saves = 0
    func load() -> [TaskHandle] { handles }
    func save(_ handles: [TaskHandle]) {
        saves += 1
        self.handles = handles
    }
}

final class FakeStarter: EngineStarting, @unchecked Sendable {
    private let lock = NSLock()
    private var count = 0
    private let failure: EngineStartError?
    let hold: Hold?

    init(failure: EngineStartError? = nil, hold: Hold? = nil) {
        self.failure = failure
        self.hold = hold
    }

    var starts: Int { lock.withLock { count } }

    func start() async throws {
        lock.withLock { count += 1 }
        if let hold { await hold.wait() }
        if let failure { throw failure }
    }
}

final class TempFolder {
    let url: URL

    init() throws {
        url = FileManager.default.temporaryDirectory.appendingPathComponent("st-\(UUID().uuidString.prefix(8))")
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    }

    deinit { try? FileManager.default.removeItem(at: url) }

    func write(_ name: String, _ text: String, mode: Int = 0o644) throws -> URL {
        let file = url.appendingPathComponent(name)
        try FileManager.default.createDirectory(
            at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try text.write(to: file, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: mode], ofItemAtPath: file.path)
        return file
    }
}
