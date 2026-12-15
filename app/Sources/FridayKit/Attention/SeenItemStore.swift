import Foundation
import os

@MainActor
public protocol SeenItemStore: AnyObject {
    func load() -> [TaskHandle]
    func save(_ handles: [TaskHandle])
}

@MainActor
public final class UserDefaultsSeenItemStore: SeenItemStore {
    public static let key = "attention.signalledHandles"

    private static let logger = Logger(subsystem: "com.gravitycar.friday", category: "attention")
    private let defaults: UserDefaults

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
    }

    public func load() -> [TaskHandle] {
        guard let stored = defaults.object(forKey: Self.key) else { return [] }
        guard let data = stored as? Data, let handles = try? JSONDecoder().decode([TaskHandle].self, from: data)
        else {
            Self.logger.error("The remembered item list could not be read; starting it again")
            return []
        }
        return handles
    }

    public func save(_ handles: [TaskHandle]) {
        do {
            defaults.set(try JSONEncoder().encode(handles), forKey: Self.key)
        } catch {
            Self.logger.error("The remembered item list could not be saved: \(String(describing: error))")
        }
    }
}
