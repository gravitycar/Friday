import Foundation
import Testing

@testable import FridayKit

@Suite struct EnginePathsTests {
    private let home = URL(fileURLWithPath: "/Users/x")

    @Test func defaultPath() throws {
        #expect(
            try EnginePaths.socketPath(environment: [:], home: home)
                == "/Users/x/Library/Application Support/Friday/engine.sock")
    }

    @Test func overridePath() throws {
        #expect(
            try EnginePaths.socketPath(environment: ["FRIDAY_ROOT": "/tmp/fr"], home: home)
                == "/tmp/fr/app-support/engine.sock")
    }

    @Test func emptyOverrideUsesDefault() throws {
        #expect(
            try EnginePaths.socketPath(environment: ["FRIDAY_ROOT": ""], home: home)
                == "/Users/x/Library/Application Support/Friday/engine.sock")
    }

    @Test func relativeOverrideIsRejected() {
        #expect(throws: EnginePathError.relativeRoot("rel")) {
            try EnginePaths.socketPath(environment: ["FRIDAY_ROOT": "rel"], home: home)
        }
    }

    @Test func overrideInsidePocFolderIsRejected() {
        #expect(throws: EnginePathError.rootInsidePocFolder("/Users/x/.friday/a")) {
            try EnginePaths.socketPath(environment: ["FRIDAY_ROOT": "/Users/x/.friday/a"], home: home)
        }
    }

    @Test func tooLongPathIsRejected() {
        let root = "/" + String(repeating: "a", count: 119)
        do {
            _ = try EnginePaths.socketPath(environment: ["FRIDAY_ROOT": root], home: home)
            Issue.record("expected a throw")
        } catch let error as EnginePathError {
            guard case .tooLong(_, let bytes) = error else {
                Issue.record("wrong error \(error)")
                return
            }
            #expect(bytes > 103)
        } catch {
            Issue.record("wrong error \(error)")
        }
    }

    @Test func installRecordPathSharesTheSocketFolder() throws {
        #expect(
            try EnginePaths.installRecordPath(environment: [:], home: home)
                == "/Users/x/Library/Application Support/Friday/install.json")
        #expect(
            try EnginePaths.installRecordPath(environment: ["FRIDAY_ROOT": "/tmp/fr"], home: home)
                == "/tmp/fr/app-support/install.json")
        #expect(throws: EnginePathError.relativeRoot("rel")) {
            try EnginePaths.installRecordPath(environment: ["FRIDAY_ROOT": "rel"], home: home)
        }
    }

    @Test(arguments: [[String: String](), ["FRIDAY_ROOT": ""], ["FRIDAY_ROOT": "/tmp/fr"], ["FRIDAY_ROOT": "/tmp/fr/"]])
    func installRecordAndSocketShareOneFolder(environment: [String: String]) throws {
        let record = URL(fileURLWithPath: try EnginePaths.installRecordPath(environment: environment, home: home))
        let socket = URL(fileURLWithPath: try EnginePaths.socketPath(environment: environment, home: home))
        #expect(record.deletingLastPathComponent() == socket.deletingLastPathComponent())
        #expect(record.lastPathComponent == "install.json")
    }

    @Test func installRecordRefusesARootInsideThePocFolder() {
        #expect(throws: EnginePathError.rootInsidePocFolder("/Users/x/.friday/sub")) {
            try EnginePaths.installRecordPath(environment: ["FRIDAY_ROOT": "/Users/x/.friday/sub"], home: home)
        }
    }

    @Test func installRecordHasNoLengthLimit() throws {
        let long = "/tmp/" + String(repeating: "a", count: 200)
        let path = try EnginePaths.installRecordPath(environment: ["FRIDAY_ROOT": long], home: home)
        #expect(path == long + "/app-support/install.json")
    }
}
