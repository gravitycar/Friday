import AppKit

@MainActor
public protocol FrameAutosaving: AnyObject {
    func setFrameAutosaveName(_ name: NSWindow.FrameAutosaveName) -> Bool
    @discardableResult func setFrameUsingName(_ name: NSWindow.FrameAutosaveName) -> Bool
}

extension NSWindow: FrameAutosaving {}

public enum WindowFrameError: Error, Equatable {
    case nameInUse(String)
}

@MainActor
public enum WindowFrameMemory {
    public static let autosaveName = "FridayMainWindow"

    public static func attach(to window: some FrameAutosaving) throws {
        window.setFrameUsingName(autosaveName)
        if !window.setFrameAutosaveName(autosaveName) {
            throw WindowFrameError.nameInUse(autosaveName)
        }
    }
}
