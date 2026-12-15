import Foundation
import Observation

@MainActor
public final class AttentionController {
    public static let maxRemembered = 5000

    public private(set) var badgeCount: Int?

    private let dock: any DockSignaling
    private let store: any SeenItemStore
    private var remembered: [TaskHandle]
    private var seen: Set<TaskHandle>
    private var badgeShown = false

    public init(dock: any DockSignaling, store: any SeenItemStore) {
        self.dock = dock
        self.store = store
        let stored = store.load()
        self.remembered = stored
        self.seen = Set(stored)
    }

    public func update(_ state: Loadable<[TaskRow]>) {
        guard case .loaded(let rows) = state else { return }
        let count: Int? = rows.isEmpty ? nil : rows.count
        if !badgeShown || count != badgeCount {
            badgeCount = count
            badgeShown = true
            dock.setBadge(count)
        }
        var fresh: [TaskHandle] = []
        for row in rows where !seen.contains(row.handle) && !fresh.contains(row.handle) {
            fresh.append(row.handle)
        }
        guard !fresh.isEmpty else { return }
        dock.bounceOnce()
        dock.playSound()
        remembered.append(contentsOf: fresh)
        seen.formUnion(fresh)
        if remembered.count > Self.maxRemembered {
            let dropped = remembered.prefix(remembered.count - Self.maxRemembered)
            seen.subtract(dropped)
            remembered.removeFirst(dropped.count)
        }
        store.save(remembered)
    }

    public func observe(_ feed: NeedsMeFeed) {
        withObservationTracking {
            update(feed.state)
        } onChange: { [weak self] in
            Task { @MainActor in self?.observe(feed) }
        }
    }
}
