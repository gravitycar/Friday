import AppKit
import Foundation
import Testing

@testable import FridayKit

@MainActor
private final class FakeWindow: FrameAutosaving {
    let defaults: UserDefaults
    var calls: [String] = []
    var nameAccepted = true
    var frame = "default"
    private var autosaveName: String?

    init(defaults: UserDefaults) { self.defaults = defaults }

    func setFrameAutosaveName(_ name: NSWindow.FrameAutosaveName) -> Bool {
        calls.append("autosave:\(name)")
        if nameAccepted { autosaveName = name }
        return nameAccepted
    }

    @discardableResult func setFrameUsingName(_ name: NSWindow.FrameAutosaveName) -> Bool {
        calls.append("restore:\(name)")
        guard let saved = defaults.string(forKey: "frame-\(name)") else { return false }
        frame = saved
        return true
    }

    func moveAndResize(to newFrame: String) {
        frame = newFrame
        if let autosaveName { defaults.set(newFrame, forKey: "frame-\(autosaveName)") }
    }
}

@MainActor
@Suite struct WindowFrameMemoryTests {
    private func scratchDefaults() throws -> (UserDefaults, String) {
        let name = "friday-test-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: name))
        return (defaults, name)
    }

    @Test func restoresThenSaves() throws {
        let (defaults, suite) = try scratchDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        let window = FakeWindow(defaults: defaults)
        try WindowFrameMemory.attach(to: window)
        #expect(window.calls == ["restore:FridayMainWindow", "autosave:FridayMainWindow"])
    }

    @Test func nameInUseThrows() throws {
        let (defaults, suite) = try scratchDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        let window = FakeWindow(defaults: defaults)
        window.nameAccepted = false
        #expect(throws: WindowFrameError.nameInUse("FridayMainWindow")) {
            try WindowFrameMemory.attach(to: window)
        }
    }

    @Test func aMovedWindowComesBackWhereItWas() throws {
        let (defaults, suite) = try scratchDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        let first = FakeWindow(defaults: defaults)
        try WindowFrameMemory.attach(to: first)
        first.moveAndResize(to: "100,200,800,600")
        let second = FakeWindow(defaults: defaults)
        try WindowFrameMemory.attach(to: second)
        #expect(second.frame == "100,200,800,600")
    }

    @Test func autosaveNameIsFixed() {
        #expect(WindowFrameMemory.autosaveName == "FridayMainWindow")
    }
}
