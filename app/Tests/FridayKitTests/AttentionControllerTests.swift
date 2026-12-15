import Foundation
import Testing

@testable import FridayKit

@MainActor @Suite struct AttentionControllerTests {
    private func rows(_ indexes: [Int]) throws -> [TaskRow] {
        try indexes.map { try RowBuilder.row($0) }
    }

    @Test func severalNewItemsGiveOneBounceAndOneSound() throws {
        let dock = RecordingDock()
        let controller = AttentionController(dock: dock, store: MemoryStore())
        controller.update(.loaded(try rows([0, 1])))
        controller.update(.loaded(try rows([0, 1])))
        #expect(dock.bounces == 1)
        #expect(dock.sounds == 1)
        #expect(controller.badgeCount == 2)
    }

    @Test func aReturningItemNeverSignalsTwice() throws {
        let dock = RecordingDock()
        let controller = AttentionController(dock: dock, store: MemoryStore())
        controller.update(.loaded(try rows([0])))
        controller.update(.loaded([]))
        controller.update(.loaded(try rows([0])))
        #expect(dock.bounces == 1)
        #expect(dock.badges == [1, nil, 1])
    }

    @Test func anUnreachableEngineKeepsTheBadge() throws {
        let dock = RecordingDock()
        let controller = AttentionController(dock: dock, store: MemoryStore())
        controller.update(.loaded(try rows([0])))
        controller.update(.unreachable)
        controller.update(.failed("x"))
        #expect(dock.badges == [1])
    }

    @Test func aRelaunchRemembersSignalledItems() throws {
        let store = MemoryStore()
        let first = AttentionController(dock: RecordingDock(), store: store)
        first.update(.loaded(try rows([0])))
        let dock = RecordingDock()
        let second = AttentionController(dock: dock, store: store)
        second.update(.loaded(try rows([0])))
        #expect(dock.bounces == 0)
    }

    @Test func firstItemsGiveABadgeOneBounceAndOneSound() throws {
        let dock = RecordingDock()
        let controller = AttentionController(dock: dock, store: MemoryStore())
        controller.update(.loaded(try rows([0, 1])))
        #expect(controller.badgeCount == 2)
        #expect(dock.badges == [2])
        #expect(dock.bounces == 1)
        #expect(dock.sounds == 1)
    }

    @Test func oneNewItemAmongKnownOnesBouncesAgain() throws {
        let dock = RecordingDock()
        let controller = AttentionController(dock: dock, store: MemoryStore())
        controller.update(.loaded(try rows([0, 1])))
        controller.update(.loaded(try rows([0, 1, 2])))
        #expect(controller.badgeCount == 3)
        #expect(dock.bounces == 2)
        #expect(dock.sounds == 2)
    }

    @Test func aBatchFromAnEmptyListIsOneSignal() throws {
        let dock = RecordingDock()
        let controller = AttentionController(dock: dock, store: MemoryStore())
        controller.update(.loaded([]))
        controller.update(.loaded(try rows([0, 1, 2])))
        #expect(dock.bounces == 1)
        #expect(dock.sounds == 1)
    }

    @Test func anEmptyListClearsTheBadgeWithoutASignal() {
        let dock = RecordingDock()
        let controller = AttentionController(dock: dock, store: MemoryStore())
        controller.update(.loaded([]))
        #expect(controller.badgeCount == nil)
        #expect(dock.bounces == 0)
        #expect(dock.sounds == 0)
    }

    @Test func aDismissedItemDropsTheBadgeWithoutASignal() throws {
        let dock = RecordingDock()
        let controller = AttentionController(dock: dock, store: MemoryStore())
        controller.update(.loaded(try rows([0, 1])))
        controller.update(.loaded(try rows([0])))
        #expect(dock.badges == [2, 1])
        #expect(dock.bounces == 1)
    }

    @Test func loadingKeepsTheBadgeAndSignalsNothing() throws {
        let dock = RecordingDock()
        let controller = AttentionController(dock: dock, store: MemoryStore())
        controller.update(.loading)
        #expect(dock.badges.isEmpty)
        controller.update(.loaded(try rows([0, 1])))
        controller.update(.loading)
        #expect(controller.badgeCount == 2)
        #expect(dock.badges == [2])
    }

    @Test func duplicateHandlesInOneListCountOnceForSignalling() throws {
        let dock = RecordingDock()
        let store = MemoryStore()
        let controller = AttentionController(dock: dock, store: store)
        controller.update(.loaded(try rows([0, 0])))
        #expect(store.handles == [try RowBuilder.row(0).handle])
        #expect(dock.bounces == 1)
    }

    @Test func itemsThatArrivedWhileClosedSignalOnceAfterARelaunch() throws {
        let store = MemoryStore()
        let first = AttentionController(dock: RecordingDock(), store: store)
        first.update(.loaded(try rows([0])))
        let dock = RecordingDock()
        let second = AttentionController(dock: dock, store: store)
        second.update(.loaded(try rows([0, 3])))
        #expect(dock.bounces == 1)
        #expect(dock.sounds == 1)
        #expect(dock.badges == [2])
    }

    @Test func unchangedListsDoNotSaveAgain() throws {
        let store = MemoryStore()
        let controller = AttentionController(dock: RecordingDock(), store: store)
        controller.update(.loaded(try rows([0, 1])))
        controller.update(.loaded(try rows([0, 1])))
        #expect(store.saves == 1)
    }

    @Test func theRememberedListIsCappedAndForgetsTheOldest() throws {
        let store = MemoryStore()
        let known = try RowBuilder.row(0).handle
        store.handles = [known] + (1..<AttentionController.maxRemembered).map(StatusFixtures.handle)
        let dock = RecordingDock()
        let controller = AttentionController(dock: dock, store: store)
        controller.update(.loaded(try rows([0])))
        #expect(dock.bounces == 0)
        controller.update(.loaded(try rows([0, 1])))
        #expect(dock.bounces == 1)
        #expect(store.handles.count == AttentionController.maxRemembered)
        #expect(store.handles.last == (try RowBuilder.row(1).handle))
        #expect(!store.handles.contains(known))
        controller.update(.loaded(try rows([0])))
        #expect(dock.bounces == 2)
    }

    @Test func followingAFeedSignalsOnceAndTracksLaterChanges() async throws {
        let dock = RecordingDock()
        let controller = AttentionController(dock: dock, store: MemoryStore())
        let served = Script<TaskList>(
            .success(try RowBuilder.taskList(fixtureRows(folder: "tasks.needsMe", file: "three-items.json"))))
        let feed = NeedsMeFeed(fetch: { try await served.run() })
        controller.observe(feed)
        await feed.refresh()
        await settle { dock.bounces == 1 }
        #expect(dock.bounces == 1)
        #expect(dock.badges == [3])
        await feed.refresh()
        #expect(dock.bounces == 1)
        await served.set(.success(try RowBuilder.taskList(try rows([40, 41]))))
        await feed.refresh()
        await settle { dock.bounces == 2 }
        #expect(dock.bounces == 2)
        #expect(controller.badgeCount == 2)
    }
}
