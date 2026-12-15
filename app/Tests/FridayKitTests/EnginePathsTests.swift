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
}
