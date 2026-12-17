import AppKit

@MainActor
public protocol RememberedWindow: AnyObject {
    var frame: NSRect { get }
    func setFrame(_ frameRect: NSRect, display flag: Bool)
}

extension NSWindow: RememberedWindow {}

@MainActor
public final class WindowFrameMemory {
    public static let defaultsKey = "Friday.mainWindowFrame"
    public static let legacyDefaultsKey = "NSWindow Frame FridayMainWindow"
    public static let windowNotifications: [Notification.Name] = [
        NSWindow.didMoveNotification,
        NSWindow.didResizeNotification,
        NSWindow.didEndLiveResizeNotification,
        NSWindow.willCloseNotification,
    ]

    private let window: any RememberedWindow
    private let defaults: UserDefaults
    private var observers: [any NSObjectProtocol] = []
    private let center: NotificationCenter

    @discardableResult
    public static func restore(
        _ window: some RememberedWindow,
        defaults: UserDefaults = .standard,
        screens: [CGRect]
    ) -> CGRect {
        let saved = WindowPlacement.parse(
            savedFrame: defaults.string(forKey: defaultsKey)
                ?? defaults.string(forKey: legacyDefaultsKey))
        let target = WindowPlacement.frame(
            saved: saved, screens: screens, defaultSize: window.frame.size)
        window.setFrame(target, display: false)
        return target
    }

    public init(
        window: some RememberedWindow,
        defaults: UserDefaults = .standard,
        center: NotificationCenter = .default
    ) {
        self.window = window
        self.defaults = defaults
        self.center = center
        for name in Self.windowNotifications {
            observers.append(
                center.addObserver(forName: name, object: window, queue: .main) { [weak self] _ in
                    MainActor.assumeIsolated { self?.save() }
                })
        }
        observers.append(
            center.addObserver(
                forName: NSApplication.willTerminateNotification, object: nil, queue: .main
            ) { [weak self] _ in
                MainActor.assumeIsolated { self?.save() }
            })
    }

    isolated deinit {
        for observer in observers { center.removeObserver(observer) }
    }

    public func save() {
        let f = window.frame
        defaults.set("\(f.minX) \(f.minY) \(f.width) \(f.height)", forKey: Self.defaultsKey)
    }
}
