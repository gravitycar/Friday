import Foundation
import Testing

@testable import FridayKit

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
                "OpenTarget.swift:NSWorkspace.shared.open", "JobFolderOpener.swift:NSWorkspace.shared.open",
                "OpenTarget.swift:activateFileViewerSelecting", "JobFolderOpener.swift:activateFileViewerSelecting",
                "TerminalLauncher.swift:/usr/bin/osascript",
            ])
    }

    @Test func dockAttentionIsOneGentleBounce() throws {
        var bouncers: [String] = []
        for file in try sourceFiles() {
            let text = try String(contentsOf: file, encoding: .utf8)
            if text.contains("requestUserAttention") { bouncers.append(file.lastPathComponent) }
            #expect(!text.contains("criticalRequest"), "\(file.lastPathComponent) asks for a critical bounce")
        }
        #expect(bouncers == ["DockSignaling.swift"])
    }

    @Test func statusBarSitsInsideTheMainWindow() throws {
        let view = try String(
            contentsOf: RepoPaths.sourcesURL.appendingPathComponent("Friday/MainWindowView.swift"), encoding: .utf8)
        #expect(view.contains("EngineStatusBar("))
    }

    @Test func fixedStatusTextHasNoDigits() throws {
        _ = try RepoPaths.requireRepoRoot()
        let text = try String(
            contentsOf: RepoPaths.sourcesURL.appendingPathComponent("FridayKit/Status/StatusText.swift"),
            encoding: .utf8)
        let literals = text.matches(of: try Regex(#""[^"]*""#)).map { String(text[$0.range]) }
        #expect(literals.count >= 16)
        for literal in literals { #expect(literal.firstMatch(of: /[0-9]/) == nil, "\(literal) holds a digit") }
    }

    @Test func noSourceUsesLaunchctlOrALoginKeychain() throws {
        for file in try sourceFiles() {
            let text = try String(contentsOf: file, encoding: .utf8)
            #expect(!text.contains("launchctl"), "\(file.lastPathComponent) calls launchctl")
            for word in ["SecItem", "SecKeychain"] {
                #expect(!text.contains(word), "\(file.lastPathComponent) uses the Keychain via \(word)")
            }
        }
    }

    private func settingsSources() throws -> [URL] {
        _ = try RepoPaths.requireRepoRoot()
        let kit = RepoPaths.sourcesURL.appendingPathComponent("FridayKit/Settings")
        let names = try FileManager.default.contentsOfDirectory(atPath: kit.path).filter { $0.hasSuffix(".swift") }
        let views = [
            "SettingsRoot", "JobsSettingsTab", "JobSettingsForm", "TextFieldRow", "EngineSettingsTab",
            "SettingsStateView",
        ]
        return names.map { kit.appendingPathComponent($0) }
            + views.map { RepoPaths.sourcesURL.appendingPathComponent("Friday/\($0).swift") }
    }

    @Test func settingsSourcesPersistNothingAndHoldNoCredential() throws {
        let files = try settingsSources()
        #expect(files.count >= 14)
        let banned = [
            "UserDefaults", "AppStorage", "SceneStorage", "SecItem", "SecKeychain", "Keychain", "token", "Token",
            "glpat", "gitlab", "GitLab", "FileHandle", "write(to", "NSKeyedArchiver",
        ]
        for file in files {
            let text = try String(contentsOf: file, encoding: .utf8)
            for word in banned {
                #expect(!text.contains(word), "\(file.lastPathComponent) mentions \(word)")
            }
        }
    }

    @Test func settingsOffersNoBartlebyLimitAndOnlyTheSixJobFields() throws {
        let draft = try String(
            contentsOf: RepoPaths.sourcesURL.appendingPathComponent("FridayKit/Settings/FieldDraft.swift"),
            encoding: .utf8)
        #expect(!draft.lowercased().contains("bartleby"))
        #expect(JobField.allCases.count == 6)
        #expect(EngineSettingField.allCases.count == 2)
    }
}
