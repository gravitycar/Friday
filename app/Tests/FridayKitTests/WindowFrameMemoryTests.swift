import AppKit
import Foundation
import Testing

@testable import FridayKit

@MainActor
private final class FakeWindow: RememberedWindow {
    var frame = NSRect(x: 0, y: 0, width: 960, height: 620)
    var calls = 0

    func setFrame(_ frameRect: NSRect, display flag: Bool) {
        calls += 1
        frame = frameRect
    }
}

private let laptop = CGRect(x: 0, y: 0, width: 1440, height: 875)
private let external = CGRect(x: 1440, y: -300, width: 2560, height: 1415)
private let leftOfLaptop = CGRect(x: -1920, y: 0, width: 1920, height: 1055)
private let belowLaptop = CGRect(x: 0, y: -1000, width: 1440, height: 1000)
private let builtIn = CGRect(x: 0, y: 74, width: 2056, height: 1216)
private let hp27 = CGRect(x: -2560, y: 492, width: 2560, height: 1440)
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

    private func saved(_ defaults: UserDefaults) -> CGRect? {
        WindowPlacement.parse(savedFrame: defaults.string(forKey: WindowFrameMemory.defaultsKey))
    }

    @Test func aMovedWindowWritesItsFrame() throws {
        let (defaults, suite) = try scratchDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        let center = NotificationCenter()
        let window = FakeWindow()
        let memory = WindowFrameMemory(window: window, defaults: defaults, center: center)
        window.frame = NSRect(x: -2000, y: 600, width: 1791, height: 900)
        center.post(name: NSWindow.didMoveNotification, object: window)
        #expect(saved(defaults) == CGRect(x: -2000, y: 600, width: 1791, height: 900))
        withExtendedLifetime(memory) {}
    }

    @Test func aResizedWindowWritesItsFrame() throws {
        let (defaults, suite) = try scratchDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        let center = NotificationCenter()
        let window = FakeWindow()
        let memory = WindowFrameMemory(window: window, defaults: defaults, center: center)
        for name in [NSWindow.didResizeNotification, NSWindow.didEndLiveResizeNotification] {
            window.frame.size.height += 100
            center.post(name: name, object: window)
            #expect(saved(defaults)?.height == window.frame.height)
        }
        withExtendedLifetime(memory) {}
    }

    @Test func closingWritesTheFinalFrame() throws {
        let (defaults, suite) = try scratchDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        let center = NotificationCenter()
        let window = FakeWindow()
        let memory = WindowFrameMemory(window: window, defaults: defaults, center: center)
        window.frame = NSRect(x: 5, y: 6, width: 700, height: 500)
        center.post(name: NSWindow.willCloseNotification, object: window)
        #expect(saved(defaults) == CGRect(x: 5, y: 6, width: 700, height: 500))
        withExtendedLifetime(memory) {}
    }

    @Test func quittingWritesTheFinalFrame() throws {
        let (defaults, suite) = try scratchDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        let center = NotificationCenter()
        let window = FakeWindow()
        let memory = WindowFrameMemory(window: window, defaults: defaults, center: center)
        window.frame = NSRect(x: 9, y: 8, width: 800, height: 600)
        center.post(name: NSApplication.willTerminateNotification, object: nil)
        #expect(saved(defaults) == CGRect(x: 9, y: 8, width: 800, height: 600))
        withExtendedLifetime(memory) {}
    }

    @Test func anotherWindowsNotificationsAreIgnored() throws {
        let (defaults, suite) = try scratchDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        let center = NotificationCenter()
        let window = FakeWindow()
        let memory = WindowFrameMemory(window: window, defaults: defaults, center: center)
        center.post(name: NSWindow.didMoveNotification, object: FakeWindow())
        #expect(saved(defaults) == nil)
        withExtendedLifetime(memory) {}
    }

    @Test func aSavedWindowComesBackExactlyOnTheAttachedDisplay() throws {
        let (defaults, suite) = try scratchDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        let center = NotificationCenter()
        let first = FakeWindow()
        let memory = WindowFrameMemory(window: first, defaults: defaults, center: center)
        first.frame = NSRect(x: -2000, y: 600, width: 1791, height: 900)
        center.post(name: NSWindow.didMoveNotification, object: first)
        let second = FakeWindow()
        let target = WindowFrameMemory.restore(
            second, defaults: defaults, screens: [builtIn, hp27])
        #expect(second.frame == NSRect(x: -2000, y: 600, width: 1791, height: 900))
        #expect(second.frame == target)
        withExtendedLifetime(memory) {}
    }

    @Test func aWindowLeftOnADetachedDisplayComesBackOnTheMainScreen() throws {
        let (defaults, suite) = try scratchDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        defaults.set("-2000 600 1791 900", forKey: WindowFrameMemory.defaultsKey)
        let window = FakeWindow()
        WindowFrameMemory.restore(window, defaults: defaults, screens: [builtIn])
        #expect(builtIn.contains(window.frame))
        #expect(window.frame.size == CGSize(width: 1791, height: 900))
    }

    @Test func theLegacyAutosaveValueIsUsedOnlyWhenTheNewKeyIsMissing() throws {
        let (defaults, suite) = try scratchDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        defaults.set(
            "-2000 600 1000 700 -2560 492 2560 1440 ", forKey: WindowFrameMemory.legacyDefaultsKey)
        let legacy = FakeWindow()
        WindowFrameMemory.restore(legacy, defaults: defaults, screens: [builtIn, hp27])
        #expect(legacy.frame == NSRect(x: -2000, y: 600, width: 1000, height: 700))
        defaults.set("-1500 700 1200 800", forKey: WindowFrameMemory.defaultsKey)
        let current = FakeWindow()
        WindowFrameMemory.restore(current, defaults: defaults, screens: [builtIn, hp27])
        #expect(current.frame == NSRect(x: -1500, y: 700, width: 1200, height: 800))
    }

    @Test func theStaleOffScreenFrameFromTheRealMacIsBroughtOntoTheMainScreen() throws {
        let (defaults, suite) = try scratchDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        defaults.set(
            "2909 -342 1791 618 -2560 492 2560 1440 ", forKey: WindowFrameMemory.legacyDefaultsKey)
        let window = FakeWindow()
        WindowFrameMemory.restore(window, defaults: defaults, screens: [builtIn, hp27])
        #expect(builtIn.contains(window.frame))
    }
}
