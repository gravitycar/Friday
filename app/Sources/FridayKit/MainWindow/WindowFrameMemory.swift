import AppKit

@MainActor
public protocol FrameAutosaving: AnyObject {
    var frame: NSRect { get }
    func setFrame(_ frameRect: NSRect, display flag: Bool)
    func setFrameAutosaveName(_ name: NSWindow.FrameAutosaveName) -> Bool
}

extension NSWindow: FrameAutosaving {}

public enum WindowFrameError: Error, Equatable {
    case nameInUse(String)
}

@MainActor
public enum WindowFrameMemory {
    public static let autosaveName = "FridayMainWindow"

    @discardableResult
    public static func attach(
        to window: some FrameAutosaving,
        defaults: UserDefaults = .standard,
        screens: [CGRect]
    ) throws -> CGRect {
        let saved = WindowPlacement.parse(
            savedFrame: defaults.string(forKey: "NSWindow Frame \(autosaveName)"))
        let target = WindowPlacement.frame(
            saved: saved, screens: screens, defaultSize: window.frame.size)
        window.setFrame(target, display: false)
        if !window.setFrameAutosaveName(autosaveName) {
            throw WindowFrameError.nameInUse(autosaveName)
        }
        return target
    }
}
