import Foundation
import Observation

@MainActor
@Observable
public final class MainWindowModel {
    public let needsMe: NeedsMeFeed
    public let handled: HandledFeed
    public let refresh: RefreshLoop
    public var selectedTab: MainTab = .needsMe
    public var needsMeSelection: TaskHandle?
    public var handledSelection: TaskHandle?

    public init(needsMe: NeedsMeFeed, handled: HandledFeed, refresh: RefreshLoop) {
        self.needsMe = needsMe
        self.handled = handled
        self.refresh = refresh
        refresh.add { [weak self] in
            await needsMe.refresh()
            self?.pruneSelection()
        }
        refresh.add { [weak self] in
            await handled.refresh()
            self?.pruneSelection()
        }
    }

    public convenience init(client: EngineClient, refresh: RefreshLoop) {
        self.init(needsMe: NeedsMeFeed(client: client), handled: HandledFeed(client: client), refresh: refresh)
    }

    public func content(for tab: MainTab) -> TabContent {
        switch tab {
        case .needsMe: return TabContent.make(needsMe.state, tab: .needsMe)
        case .handled: return TabContent.make(handled.rows, tab: .handled)
        }
    }

    public func setHandledFilter(_ filter: HandledFilter) async {
        await handled.setFilter(filter)
        pruneSelection()
    }

    public func retry() {
        refresh.refreshNow()
    }

    private func pruneSelection() {
        if let selected = needsMeSelection, case .loaded(let rows) = needsMe.state,
            !rows.contains(where: { $0.handle == selected })
        {
            needsMeSelection = nil
        }
        if let selected = handledSelection, case .loaded(let rows) = handled.rows,
            !rows.contains(where: { $0.handle == selected })
        {
            handledSelection = nil
        }
    }
}
