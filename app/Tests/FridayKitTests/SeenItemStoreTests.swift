import Foundation
import Testing

@testable import FridayKit

@MainActor @Suite struct SeenItemStoreTests {
    private func scratch() throws -> (UserDefaults, String) {
        let name = "friday-test-\(UUID().uuidString)"
        return (try #require(UserDefaults(suiteName: name)), name)
    }

    @Test func handlesRoundTripInOrder() throws {
        let (defaults, name) = try scratch()
        defer { defaults.removePersistentDomain(forName: name) }
        let store = UserDefaultsSeenItemStore(defaults: defaults)
        #expect(store.load().isEmpty)
        let handles = [StatusFixtures.handle(3), StatusFixtures.handle(1), StatusFixtures.handle(2)]
        store.save(handles)
        #expect(UserDefaultsSeenItemStore(defaults: defaults).load() == handles)
    }

    @Test(arguments: ["number", "string", "notJson", "wrongShape"])
    func anUnreadableValueResetsToEmpty(kind: String) throws {
        let (defaults, name) = try scratch()
        defer { defaults.removePersistentDomain(forName: name) }
        switch kind {
        case "number": defaults.set(7, forKey: UserDefaultsSeenItemStore.key)
        case "string": defaults.set("tk_bbbbbbbbbbbbbbbb", forKey: UserDefaultsSeenItemStore.key)
        case "notJson": defaults.set(Data("not json".utf8), forKey: UserDefaultsSeenItemStore.key)
        default: defaults.set(Data("[\"x\"]".utf8), forKey: UserDefaultsSeenItemStore.key)
        }
        #expect(UserDefaultsSeenItemStore(defaults: defaults).load().isEmpty)
    }

    @Test func aResetListSignalsAgainThroughTheController() throws {
        let (defaults, name) = try scratch()
        defer { defaults.removePersistentDomain(forName: name) }
        defaults.set(5, forKey: UserDefaultsSeenItemStore.key)
        let dock = RecordingDock()
        let controller = AttentionController(dock: dock, store: UserDefaultsSeenItemStore(defaults: defaults))
        controller.update(.loaded([try RowBuilder.row(0)]))
        #expect(dock.bounces == 1)
        #expect(UserDefaultsSeenItemStore(defaults: defaults).load() == [try RowBuilder.row(0).handle])
    }

    @Test func storedValueIsJsonDataNotAPlainStringList() throws {
        let (defaults, name) = try scratch()
        defer { defaults.removePersistentDomain(forName: name) }
        UserDefaultsSeenItemStore(defaults: defaults).save([StatusFixtures.handle(1)])
        #expect(defaults.data(forKey: UserDefaultsSeenItemStore.key) != nil)
    }
}
