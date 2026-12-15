import Foundation
import Testing

@testable import FridayKit

@MainActor
private func inertActions(_ loop: RefreshLoop) -> ItemActions {
    ItemActions(
        change: { _, _ in }, resume: { _ in throw CancellationError() }, refresh: loop,
        terminal: InertTerminal(), opener: InertOpener())
}

private struct InertTerminal: TerminalOpening {
    func open(_ command: String) async throws {}
}

private struct InertOpener: URLOpening {
    func open(_ target: OpenTarget) throws {}
}

@MainActor
private struct Rig {
    let needs: Script<TaskList>
    let handled: Script<HandledList>
    let loop: RefreshLoop
    let model: MainWindowModel

    init(needsRows: [TaskRow], handledRows: [TaskRow]) throws {
        needs = Script(.success(try RowBuilder.taskList(needsRows)))
        handled = Script(.success(try RowBuilder.handledList(handledRows)))
        loop = RefreshLoop(sleep: { _ in try await Task.sleep(for: .seconds(3600)) })
        let needs = self.needs
        let handled = self.handled
        model = MainWindowModel(
            needsMe: NeedsMeFeed(fetch: { try await needs.run() }),
            handled: HandledFeed(fetch: { _ in try await handled.run() }, calendar: losAngeles()),
            refresh: loop,
            needsMeDetail: TaskDetailFeed(fetch: { _ in throw CancellationError() }),
            handledDetail: TaskDetailFeed(fetch: { _ in throw CancellationError() }),
            actions: inertActions(loop))
    }

    func tick() async {
        let before = loop.tickCount
        loop.refreshNow()
        await settle { loop.tickCount > before }
        await settle {
            let n = await needs.calls
            let h = await handled.calls
            return n >= loop.tickCount && h >= loop.tickCount
        }
        try? await Task.sleep(for: .milliseconds(30))
    }
}

@MainActor
@Suite struct MainWindowModelTests {
    @Test func oneTickRefreshesBothLists() async throws {
        let rig = try Rig(needsRows: try RowBuilder.rows(2), handledRows: try RowBuilder.rows(3))
        await rig.tick()
        #expect(await rig.needs.calls == 1)
        #expect(await rig.handled.calls == 1)
        #expect(rig.model.content(for: .needsMe) == .rows(try RowBuilder.rows(2)))
        #expect(rig.model.content(for: .handled) == .rows(try RowBuilder.rows(3)))
    }

    @Test func hiddenTabStillRefreshes() async throws {
        let rig = try Rig(needsRows: try RowBuilder.rows(1), handledRows: try RowBuilder.rows(1))
        rig.model.selectedTab = .needsMe
        await rig.tick()
        await rig.tick()
        #expect(await rig.handled.calls == 2)
    }

    @Test func startsOnNeedsMeAndLoading() throws {
        let rig = try Rig(needsRows: [], handledRows: [])
        #expect(rig.model.selectedTab == .needsMe)
        #expect(rig.model.content(for: .needsMe) == .progress)
        #expect(rig.model.content(for: .handled) == .progress)
    }

    @Test func selectionStaysWhileTheItemIsStillListed() async throws {
        let rig = try Rig(needsRows: try RowBuilder.rows(3), handledRows: try RowBuilder.rows(3))
        let handle = try RowBuilder.row(1).handle
        rig.model.needsMeSelection = handle
        rig.model.handledSelection = handle
        await rig.tick()
        #expect(rig.model.needsMeSelection == handle)
        #expect(rig.model.handledSelection == handle)
    }

    @Test func changingTheFilterClearsASelectionThatIsNoLongerListed() async throws {
        let rig = try Rig(needsRows: [], handledRows: try RowBuilder.rows(3))
        await rig.tick()
        rig.model.handledSelection = try RowBuilder.row(2).handle
        await rig.handled.set(.success(try RowBuilder.handledList([try RowBuilder.row(0)])))
        await rig.model.setHandledFilter(HandledFilter(search: "ion"))
        #expect(rig.model.handledSelection == nil)
    }

    @Test func selectionClearsWhenTheItemIsGone() async throws {
        let rig = try Rig(needsRows: try RowBuilder.rows(3), handledRows: try RowBuilder.rows(3))
        rig.model.needsMeSelection = try RowBuilder.row(1).handle
        rig.model.handledSelection = try RowBuilder.row(2).handle
        await rig.needs.set(.success(try RowBuilder.taskList([try RowBuilder.row(0)])))
        await rig.handled.set(.success(try RowBuilder.handledList([try RowBuilder.row(0)])))
        await rig.tick()
        #expect(rig.model.needsMeSelection == nil)
        #expect(rig.model.handledSelection == nil)
    }

    @Test func selectionClearsWhenTheListBecomesEmpty() async throws {
        let rig = try Rig(needsRows: [], handledRows: [])
        rig.model.needsMeSelection = try RowBuilder.row(1).handle
        await rig.tick()
        #expect(rig.model.needsMeSelection == nil)
    }

    @Test func selectionKeptWhileTheEngineIsDown() async throws {
        let rig = try Rig(needsRows: try RowBuilder.rows(3), handledRows: try RowBuilder.rows(3))
        let handle = try RowBuilder.row(1).handle
        await rig.tick()
        rig.model.needsMeSelection = handle
        rig.model.handledSelection = handle
        let down = EngineClientError.unreachable(socketPath: "s", reason: "down")
        await rig.needs.set(.failure(down))
        await rig.handled.set(.failure(down))
        await rig.tick()
        #expect(rig.model.content(for: .needsMe) == .engineNotRunning)
        #expect(rig.model.content(for: .handled) == .engineNotRunning)
        #expect(rig.model.needsMeSelection == handle)
        #expect(rig.model.handledSelection == handle)
    }

    @Test func selectionKeptWhileALoadFails() async throws {
        let rig = try Rig(needsRows: try RowBuilder.rows(3), handledRows: try RowBuilder.rows(3))
        let handle = try RowBuilder.row(1).handle
        await rig.tick()
        rig.model.needsMeSelection = handle
        await rig.needs.set(.failure(EngineClientError.api(ApiError(code: .engineError, message: "bad"))))
        await rig.tick()
        #expect(rig.model.content(for: .needsMe) == .failure(message: "bad"))
        #expect(rig.model.needsMeSelection == handle)
    }

    @Test func lostEngineAfterALoadShowsTheMessageNotOldRows() async throws {
        let rig = try Rig(needsRows: try RowBuilder.rows(2), handledRows: try RowBuilder.rows(2))
        await rig.tick()
        await rig.needs.set(.failure(EngineClientError.unreachable(socketPath: "s", reason: "down")))
        await rig.tick()
        #expect(rig.model.content(for: .needsMe) == .engineNotRunning)
    }

    @Test func retryRunsOneExtraTick() async throws {
        let rig = try Rig(needsRows: [], handledRows: [])
        await rig.tick()
        let before = rig.loop.tickCount
        rig.model.retry()
        await settle { rig.loop.tickCount == before + 1 }
        #expect(rig.loop.tickCount == before + 1)
        await settle { await rig.needs.calls == 2 }
        #expect(await rig.needs.calls == 2)
    }

    @Test func filterChangeShowsProgressOnTheHandledTabOnly() async throws {
        let rig = try Rig(needsRows: try RowBuilder.rows(1), handledRows: try RowBuilder.rows(1))
        await rig.tick()
        await rig.model.handled.setFilter(HandledFilter(search: "ion"))
        #expect(rig.model.content(for: .needsMe) == .rows(try RowBuilder.rows(1)))
        #expect(rig.model.content(for: .handled) == .rows(try RowBuilder.rows(1)))
    }

    @Test func tickInFlightDuringFilterChangeDoesNotOverwrite() async throws {
        let hold = Hold()
        let stale = try RowBuilder.handledList([try RowBuilder.row(1, name: "stale")])
        let fresh = try RowBuilder.handledList([try RowBuilder.row(2, name: "fresh")], search: "ion")
        let loop = RefreshLoop(sleep: { _ in try await Task.sleep(for: .seconds(3600)) })
        let model = MainWindowModel(
            needsMe: NeedsMeFeed(fetch: { try RowBuilder.taskList([]) }),
            handled: HandledFeed(
                fetch: { query in
                    if query.search == nil {
                        await hold.wait()
                        return stale
                    }
                    return fresh
                }, calendar: losAngeles()),
            refresh: loop,
            needsMeDetail: TaskDetailFeed(fetch: { _ in throw CancellationError() }),
            handledDetail: TaskDetailFeed(fetch: { _ in throw CancellationError() }),
            actions: inertActions(loop))
        loop.refreshNow()
        await settle { await hold.arrivals == 1 }
        await model.handled.setFilter(HandledFilter(search: "ion"))
        await hold.release()
        await settle { loop.tickCount == 1 && model.handled.state == .loaded(fresh) }
        try? await Task.sleep(for: .milliseconds(50))
        #expect(model.handled.state == .loaded(fresh))
    }
}
