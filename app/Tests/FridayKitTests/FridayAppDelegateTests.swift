import AppKit
import Testing

@testable import FridayKit

@MainActor @Suite struct FridayAppDelegateTests {
    @Test func theAppKeepsRunningWhenTheLastWindowCloses() {
        let delegate = FridayAppDelegate()
        #expect(delegate.applicationShouldTerminateAfterLastWindowClosed(NSApplication.shared) == false)
    }
}
