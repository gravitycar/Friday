import AppKit
import os

@MainActor
public protocol DockSignaling: AnyObject {
    func setBadge(_ count: Int?)
    func bounceOnce()
    func playSound()
}

@MainActor
public final class AppKitDock: DockSignaling {
    public static let soundName = "Glass"

    private static let logger = Logger(subsystem: "com.gravitycar.friday", category: "attention")

    public init() {}

    public func setBadge(_ count: Int?) {
        NSApp.dockTile.badgeLabel = count.map(String.init)
    }

    public func bounceOnce() {
        NSApp.requestUserAttention(.informationalRequest)
    }

    public func playSound() {
        if let sound = NSSound(named: NSSound.Name(Self.soundName)) {
            sound.play()
        } else {
            Self.logger.error("System sound \(Self.soundName) is missing; playing the alert beep")
            NSSound.beep()
        }
    }
}
