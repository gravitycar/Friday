import Foundation
import Testing

@testable import FridayKit

@MainActor
private struct DetailRig {
    let needs: Script<TaskList>
    let handled: Script<HandledList>
    let needsDetail: Script<TaskDetail>
    let handledDetail: Script<TaskDetail>
    let change: Script<Void>
    let loop: RefreshLoop
    let model: MainWindowModel

    init(needsRows: [TaskRow], handledRows: [TaskRow]) throws {
        needs = Script(.success(try RowBuilder.taskList(needsRows)))
        handled = Script(.success(try RowBuilder.handledList(handledRows)))
        needsDetail = Script(.success(try DetailFixtures.detail()))
        handledDetail = Script(.success(try DetailFixtures.detail(DetailFixtures.childFile)))
        change = Script(.failure(EngineClientError.api(ApiError(code: .notAllowed, message: "Refused."))))
        loop = RefreshLoop(sleep: { _ in try await Task.sleep(for: .seconds(3600)) })
        let needs = self.needs
        let handled = self.handled
        let needsDetail = self.needsDetail
        let handledDetail = self.handledDetail
        let change = self.change
        model = MainWindowModel(
            needsMe: NeedsMeFeed(fetch: { try await needs.run() }),
            handled: HandledFeed(fetch: { _ in try await handled.run() }, calendar: losAngeles()),
            refresh: loop,
            needsMeDetail: TaskDetailFeed(fetch: { _ in try await needsDetail.run() }),
            handledDetail: TaskDetailFeed(fetch: { _ in try await handledDetail.run() }),
            actions: ItemActions(
                change: { _, _ in try await change.run() }, resume: { _ in throw CancellationError() },
                refresh: loop, terminal: FakeTerminal(), opener: FakeOpener()))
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
        try? await Task.sleep(for: .milliseconds(60))
    }
}

@MainActor
@Suite struct MainWindowDetailTests {
    @Test func oneTickRefreshesEachSelectedDetailOnce() async throws {
        let rig = try DetailRig(needsRows: try RowBuilder.rows(2), handledRows: try RowBuilder.rows(2))
        await rig.model.detail(for: .needsMe).show(try RowBuilder.row(0).handle)
        await rig.model.detail(for: .handled).show(try RowBuilder.row(1).handle)
        #expect(await rig.needsDetail.calls == 1)
        #expect(await rig.handledDetail.calls == 1)
        await rig.tick()
        #expect(await rig.needsDetail.calls == 2)
        #expect(await rig.handledDetail.calls == 2)
    }

    @Test func noSelectionMeansNoDetailCall() async throws {
        let rig = try DetailRig(needsRows: try RowBuilder.rows(2), handledRows: try RowBuilder.rows(2))
        await rig.tick()
        await rig.tick()
        #expect(await rig.needsDetail.calls == 0)
        #expect(await rig.handledDetail.calls == 0)
        #expect(rig.model.detailContent(for: .needsMe) == .nothingSelected)
        #expect(rig.model.detailContent(for: .handled) == .nothingSelected)
    }

    @Test func detailFeedIsPerTab() throws {
        let rig = try DetailRig(needsRows: [], handledRows: [])
        #expect(rig.model.detail(for: .needsMe) === rig.model.needsMeDetail)
        #expect(rig.model.detail(for: .handled) === rig.model.handledDetail)
    }

    @Test func rowsForATabAreTheLoadedRowsOrEmpty() async throws {
        let rig = try DetailRig(needsRows: try RowBuilder.rows(2), handledRows: try RowBuilder.rows(3))
        #expect(rig.model.rows(for: .needsMe).isEmpty)
        await rig.tick()
        #expect(rig.model.rows(for: .needsMe) == (try RowBuilder.rows(2)))
        #expect(rig.model.rows(for: .handled) == (try RowBuilder.rows(3)))
    }

    @Test func errorsForItemsGoneFromBothListsArePruned() async throws {
        let rig = try DetailRig(needsRows: try RowBuilder.rows(2), handledRows: try RowBuilder.rows(2))
        await rig.tick()
        let listed = try DetailFixtures.row(0, actions: ["done"])
        let gone = try DetailFixtures.row(7, actions: ["done"])
        await rig.model.actions.perform(.done, on: listed)
        await rig.model.actions.perform(.done, on: gone)
        #expect(rig.model.actions.error(for: gone.handle) == "Refused.")
        await rig.tick()
        #expect(rig.model.actions.error(for: gone.handle) == nil)
        #expect(rig.model.actions.error(for: listed.handle) == "Refused.")
    }

    @Test func errorOfAnItemStillInTheOtherListIsKept() async throws {
        let rig = try DetailRig(needsRows: [try RowBuilder.row(0)], handledRows: [try RowBuilder.row(1)])
        await rig.tick()
        let inHandled = try DetailFixtures.row(1, actions: ["done"])
        await rig.model.actions.perform(.done, on: inHandled)
        await rig.needs.set(.success(try RowBuilder.taskList([])))
        await rig.tick()
        #expect(rig.model.actions.error(for: inHandled.handle) == "Refused.")
    }

    @Test func errorsAreKeptWhileTheEngineIsDown() async throws {
        let rig = try DetailRig(needsRows: try RowBuilder.rows(1), handledRows: try RowBuilder.rows(1))
        await rig.tick()
        let gone = try DetailFixtures.row(7, actions: ["done"])
        await rig.model.actions.perform(.done, on: gone)
        let down = EngineClientError.unreachable(socketPath: "s", reason: "down")
        await rig.needs.set(.failure(down))
        await rig.handled.set(.failure(down))
        await rig.tick()
        #expect(rig.model.actions.error(for: gone.handle) == "Refused.")
    }
}
