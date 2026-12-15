import Foundation
import Observation

@MainActor
@Observable
public final class MainWindowModel {
    public let needsMe: NeedsMeFeed
    public let handled: HandledFeed
    public let refresh: RefreshLoop
    public let needsMeDetail: TaskDetailFeed
    public let handledDetail: TaskDetailFeed
    public let actions: ItemActions
    public var selectedTab: MainTab = .needsMe
    public var needsMeSelection: TaskHandle?
    public var handledSelection: TaskHandle?

    public init(
        needsMe: NeedsMeFeed,
        handled: HandledFeed,
        refresh: RefreshLoop,
        needsMeDetail: TaskDetailFeed,
        handledDetail: TaskDetailFeed,
        actions: ItemActions
    ) {
        self.needsMe = needsMe
        self.handled = handled
        self.refresh = refresh
        self.needsMeDetail = needsMeDetail
        self.handledDetail = handledDetail
        self.actions = actions
        refresh.add { [weak self] in
            await needsMe.refresh()
            self?.pruneSelection()
        }
        refresh.add { [weak self] in
            await handled.refresh()
            self?.pruneSelection()
        }
        refresh.add { await needsMeDetail.refresh() }
        refresh.add { await handledDetail.refresh() }
    }

    public convenience init(client: EngineClient, refresh: RefreshLoop) {
        self.init(
            needsMe: NeedsMeFeed(client: client),
            handled: HandledFeed(client: client),
            refresh: refresh,
            needsMeDetail: TaskDetailFeed(client: client),
            handledDetail: TaskDetailFeed(client: client),
            actions: ItemActions(client: client, refresh: refresh))
    }

    public func detail(for tab: MainTab) -> TaskDetailFeed {
        switch tab {
        case .needsMe: return needsMeDetail
        case .handled: return handledDetail
        }
    }

    public func detailContent(for tab: MainTab) -> DetailContent {
        let feed = detail(for: tab)
        return DetailContent.make(handle: feed.handle, state: feed.state)
    }

    public func rows(for tab: MainTab) -> [TaskRow] {
        switch tab {
        case .needsMe: if case .loaded(let rows) = needsMe.state { return rows }
        case .handled: if case .loaded(let rows) = handled.rows { return rows }
        }
        return []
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
        if case .loaded(let a) = needsMe.state, case .loaded(let b) = handled.rows {
            actions.prune(keeping: Set((a + b).map(\.handle)))
        }
    }
}
