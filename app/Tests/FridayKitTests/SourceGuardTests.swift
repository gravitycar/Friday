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

    @Test func sourcesNeverRenderAHandle() throws {
        let interpolation = try Regex(#"\\\([^)]*[hH]andle[^)]*\)"#)
        let textOfHandle = try Regex(#"Text\([^)]*[hH]andle"#)
        for file in try sourceFiles() {
            let text = try String(contentsOf: file, encoding: .utf8)
            #expect(!text.contains("handle.rawValue"), "\(file.lastPathComponent) reads a handle's raw value")
            #expect(text.firstMatch(of: interpolation) == nil, "\(file.lastPathComponent) interpolates a handle")
            #expect(text.firstMatch(of: textOfHandle) == nil, "\(file.lastPathComponent) shows a handle")
        }
    }

    @Test func rowsAreIdentifiedByHandleOnly() throws {
        let list = try String(
            contentsOf: RepoPaths.sourcesURL.appendingPathComponent("Friday/TaskListTab.swift"), encoding: .utf8)
        #expect(list.contains("id: \\.handle"))
    }

    @Test func untrustedTextIsNeverParsedAsMarkdownOrLinks() throws {
        for file in try sourceFiles() {
            let text = try String(contentsOf: file, encoding: .utf8)
            #expect(!text.lowercased().contains("markdown"), "\(file.lastPathComponent) mentions markdown")
            #expect(!text.contains("AttributedString"), "\(file.lastPathComponent) builds attributed text")
            #expect(!text.contains("LocalizedStringKey"), "\(file.lastPathComponent) uses localized keys")
        }
    }

    @Test func nothingIsOpenedOrScriptedExceptThroughTheInjectedSeams() throws {
        var openers: [String] = []
        for file in try sourceFiles() {
            let text = try String(contentsOf: file, encoding: .utf8)
            for word in [
                "NSWorkspace.shared.open", "activateFileViewerSelecting", "NSAppleScript", "/usr/bin/osascript",
            ]
            where text.contains(word) { openers.append("\(file.lastPathComponent):\(word)") }
        }
        #expect(
            Set(openers) == [
                "OpenTarget.swift:NSWorkspace.shared.open", "OpenTarget.swift:activateFileViewerSelecting",
                "TerminalLauncher.swift:/usr/bin/osascript",
            ])
    }
}
