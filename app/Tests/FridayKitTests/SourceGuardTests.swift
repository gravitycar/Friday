import Foundation
import Testing

@Suite struct SourceGuardTests {
    private func sourceFiles() throws -> [URL] {
        _ = try RepoPaths.requireRepoRoot()
        let enumerator = try #require(
            FileManager.default.enumerator(at: RepoPaths.sourcesURL, includingPropertiesForKeys: nil))
        return enumerator.compactMap { $0 as? URL }.filter { $0.pathExtension == "swift" }
    }

    @Test func noMenuBarItemOrNotificationApi() throws {
        let banned = ["MenuBarExtra", "NSStatusBar", "NSStatusItem", "UserNotifications", "NSUserNotification"]
        for file in try sourceFiles() {
            let text = try String(contentsOf: file, encoding: .utf8)
            for word in banned {
                #expect(!text.contains(word), "\(file.lastPathComponent) mentions \(word)")
            }
        }
    }

    @Test func oneWindowScene() throws {
        let app = try String(
            contentsOf: RepoPaths.sourcesURL.appendingPathComponent("Friday/FridayApp.swift"), encoding: .utf8)
        #expect(app.contains("Window("))
        #expect(!app.contains("WindowGroup"))
    }
}
