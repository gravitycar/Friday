import AppKit
import Foundation
import Testing

@testable import FridayKit

@MainActor
private final class FakeWindow: FrameAutosaving {
    let defaults: UserDefaults
    var calls: [String] = []
    var nameAccepted = true
    var frame = NSRect(x: 0, y: 0, width: 960, height: 620)
    private var autosaveName: String?

    init(defaults: UserDefaults) { self.defaults = defaults }

    func setFrame(_ frameRect: NSRect, display flag: Bool) {
        calls.append("setFrame")
        frame = frameRect
    }

    func setFrameAutosaveName(_ name: NSWindow.FrameAutosaveName) -> Bool {
        calls.append("autosave:\(name)")
        if nameAccepted { autosaveName = name }
        return nameAccepted
    }

    func moveAndResize(to newFrame: NSRect) {
        frame = newFrame
        if let autosaveName {
            defaults.set(
                "\(Int(newFrame.minX)) \(Int(newFrame.minY)) \(Int(newFrame.width)) \(Int(newFrame.height)) 0 0 1440 900",
                forKey: "NSWindow Frame \(autosaveName)")
        }
    }
}

private let laptop = CGRect(x: 0, y: 0, width: 1440, height: 875)
private let external = CGRect(x: 1440, y: -300, width: 2560, height: 1415)
private let leftOfLaptop = CGRect(x: -1920, y: 0, width: 1920, height: 1055)
private let belowLaptop = CGRect(x: 0, y: -1000, width: 1440, height: 1000)
private let size = CGSize(width: 960, height: 620)

@Suite struct WindowPlacementTests {
    @Test func savedFrameOnAttachedSecondScreenIsKeptExactly() {
        let saved = CGRect(x: 2000, y: -100, width: 1000, height: 1200)
        #expect(
            WindowPlacement.frame(saved: saved, screens: [laptop, external], defaultSize: size)
                == saved)
    }

    @Test func detachedSecondScreenMovesWindowOntoMainScreenKeepingSize() {
        let saved = CGRect(x: 2000, y: -100, width: 1000, height: 700)
        let result = WindowPlacement.frame(saved: saved, screens: [laptop], defaultSize: size)
        #expect(result.size == saved.size)
        #expect(laptop.contains(result))
    }

    @Test func detachedScreenClampsAWindowLargerThanTheMainScreen() {
        let saved = CGRect(x: 2000, y: -100, width: 1000, height: 1200)
        let result = WindowPlacement.frame(saved: saved, screens: [laptop], defaultSize: size)
        #expect(result.size == CGSize(width: 1000, height: 875))
        #expect(laptop.contains(result))
    }

    @Test func halfOffScreenWindowIsPulledFullyOn() {
        let saved = CGRect(x: 1000, y: 400, width: 800, height: 600)
        let result = WindowPlacement.frame(saved: saved, screens: [laptop], defaultSize: size)
        #expect(result == CGRect(x: 640, y: 275, width: 800, height: 600))
    }

    @Test func mostlyOffScreenWindowOnAttachedScreensMovesToMain() {
        let saved = CGRect(x: 1400, y: 840, width: 800, height: 600)
        let result = WindowPlacement.frame(
            saved: saved, screens: [laptop, leftOfLaptop], defaultSize: size)
        #expect(laptop.contains(result))
        #expect(result.size == saved.size)
    }

    @Test func displayToTheLeftWithNegativeCoordinatesWorks() {
        let saved = CGRect(x: -1500, y: 100, width: 900, height: 700)
        #expect(
            WindowPlacement.frame(saved: saved, screens: [laptop, leftOfLaptop], defaultSize: size)
                == saved)
    }

    @Test func displayBelowWithNegativeYWorks() {
        let saved = CGRect(x: 100, y: -800, width: 900, height: 700)
        #expect(
            WindowPlacement.frame(saved: saved, screens: [laptop, belowLaptop], defaultSize: size)
                == saved)
    }

    @Test func negativeDisplayDetachedMovesToMain() {
        let saved = CGRect(x: -1500, y: 100, width: 900, height: 700)
        let result = WindowPlacement.frame(saved: saved, screens: [laptop], defaultSize: size)
        #expect(laptop.contains(result))
        #expect(result.size == saved.size)
    }

    @Test func straddlingWindowSettlesOnTheScreenItOverlapsMost() {
        let saved = CGRect(x: 1200, y: 100, width: 800, height: 600)
        let result = WindowPlacement.frame(
            saved: saved, screens: [laptop, external], defaultSize: size)
        #expect(external.contains(result))
        #expect(result.size == saved.size)
    }

    @Test func noSavedFrameCentresTheDefaultSizeOnTheMainScreen() {
        let result = WindowPlacement.frame(saved: nil, screens: [laptop, external], defaultSize: size)
        #expect(result == CGRect(x: 240, y: 127.5, width: 960, height: 620))
    }

    @Test func parsesTheFirstFourNumbersOfAnAppKitFrameString() {
        #expect(
            WindowPlacement.parse(savedFrame: "2000 -100 1000 1200 1440 -300 2560 1415")
                == CGRect(x: 2000, y: -100, width: 1000, height: 1200))
        #expect(WindowPlacement.parse(savedFrame: "garbage") == nil)
        #expect(WindowPlacement.parse(savedFrame: nil) == nil)
    }
}

@MainActor
@Suite struct WindowFrameMemoryTests {
    private func scratchDefaults() throws -> (UserDefaults, String) {
        let name = "friday-test-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: name))
        return (defaults, name)
    }

    @Test func placesThenStartsSaving() throws {
        let (defaults, suite) = try scratchDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        let window = FakeWindow(defaults: defaults)
        try WindowFrameMemory.attach(to: window, defaults: defaults, screens: [laptop])
        #expect(window.calls == ["setFrame", "autosave:FridayMainWindow"])
    }

    @Test func nameInUseThrows() throws {
        let (defaults, suite) = try scratchDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        let window = FakeWindow(defaults: defaults)
        window.nameAccepted = false
        #expect(throws: WindowFrameError.nameInUse("FridayMainWindow")) {
            try WindowFrameMemory.attach(to: window, defaults: defaults, screens: [laptop])
        }
    }

    @Test func aMovedWindowComesBackWhereItWas() throws {
        let (defaults, suite) = try scratchDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        let first = FakeWindow(defaults: defaults)
        try WindowFrameMemory.attach(to: first, defaults: defaults, screens: [laptop, external])
        first.moveAndResize(to: NSRect(x: 2000, y: -100, width: 1000, height: 1200))
        let second = FakeWindow(defaults: defaults)
        try WindowFrameMemory.attach(to: second, defaults: defaults, screens: [laptop, external])
        #expect(second.frame == NSRect(x: 2000, y: -100, width: 1000, height: 1200))
    }

    @Test func aWindowLeftOnADetachedDisplayComesBackOnTheMainScreen() throws {
        let (defaults, suite) = try scratchDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        let first = FakeWindow(defaults: defaults)
        try WindowFrameMemory.attach(to: first, defaults: defaults, screens: [laptop, external])
        first.moveAndResize(to: NSRect(x: 2000, y: -100, width: 1000, height: 700))
        let second = FakeWindow(defaults: defaults)
        let target = try WindowFrameMemory.attach(
            to: second, defaults: defaults, screens: [laptop])
        #expect(laptop.contains(second.frame))
        #expect(second.frame == target)
    }

    @Test func autosaveNameIsFixed() {
        #expect(WindowFrameMemory.autosaveName == "FridayMainWindow")
    }
}
