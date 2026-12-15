import Foundation
import Testing

@testable import FridayKit

@MainActor
@Suite struct EngineSettingsModelTests {
    private struct Rig {
        let router: FixtureRouter
        let server: FakeEngineServer
        let model: EngineSettingsModel
        let reloads: Counter
    }

    private actor Counter {
        private(set) var value = 0
        func bump() { value += 1 }
    }

    private func rig(_ table: [String: [FixtureReply]]) throws -> Rig {
        let router = FixtureRouter(table)
        let server = try FakeEngineServer(reply: router.handler)
        let reloads = Counter()
        let model = EngineSettingsModel(client: fixtureClient(server), checkoutChanged: { await reloads.bump() })
        return Rig(router: router, server: server, model: model, reloads: reloads)
    }

    private func loaded(_ extra: [String: [FixtureReply]] = [:]) async throws -> Rig {
        var table: [String: [FixtureReply]] = ["settings.get": [.fixture(SettingsFixtures.defaults)]]
        for (method, replies) in extra { table[method] = replies }
        let made = try rig(table)
        await made.model.refresh()
        return made
    }

    @Test func theSettingsLoad() async throws {
        let made = try await loaded()
        guard case .loaded(let settings) = made.model.settings else {
            Issue.record("not loaded")
            return
        }
        #expect(settings.runLimits.mac == 2)
        #expect(settings.repos.count == 3)
        #expect(made.model.text(for: .runLimitMac) == "2")
        #expect(made.model.text(for: .checkoutPath) == "/Users/mike/projects/Friday")
    }

    @Test func onlyTheMacLimitAndTheCheckoutCanBeEdited() {
        #expect(EngineSettingField.allCases == [.runLimitMac, .checkoutPath])
    }

    @Test func theMacLimitIsSavedThroughSettingsSet() async throws {
        let made = try await loaded(["settings.set": [.fixture("settings.set/mac-limit.json")]])
        made.model.edit(.runLimitMac, text: "3")
        await made.model.save(.runLimitMac)
        #expect(
            made.router.params(of: "settings.set")
                == [.object(["field": .string("run_limit_mac"), "value": .number(3)])])
        guard case .loaded(let settings) = made.model.settings else {
            Issue.record("not loaded")
            return
        }
        #expect(settings.runLimits == RunLimits(mac: 3))
        #expect(made.model.drafts[.runLimitMac] == nil)
        #expect(await made.reloads.value == 0)
    }

    @Test func noRequestIsSentWhileTyping() async throws {
        let made = try await loaded()
        made.model.edit(.runLimitMac, text: "3")
        made.model.edit(.checkoutPath, text: "/somewhere")
        try? await Task.sleep(for: .milliseconds(100))
        #expect(made.router.methods == ["settings.get"])
        #expect(made.model.drafts[.runLimitMac]?.state == .editing)
    }

    @Test func aLimitThatIsNotAWholeNumberIsRefusedAtOnce() async throws {
        let made = try await loaded()
        made.model.edit(.runLimitMac, text: "2.5")
        #expect(made.model.drafts[.runLimitMac]?.state == .refused(SettingsText.enterWholeNumber))
        await made.model.save(.runLimitMac)
        #expect(made.router.count(of: "settings.set") == 0)
    }

    @Test func theEnginesRefusalOfALimitIsShownExactly() async throws {
        let made = try await loaded([
            "settings.set": [.error(code: "invalid_value", message: "Use 1 to 16.", field: "run_limit_mac")]
        ])
        made.model.edit(.runLimitMac, text: "99")
        await made.model.save(.runLimitMac)
        #expect(made.model.drafts[.runLimitMac]?.state == .refused("Use 1 to 16."))
        #expect(made.model.text(for: .runLimitMac) == "99")
    }

    @Test func aMissingCheckoutKeepsTheDraftAndDoesNotReloadJobs() async throws {
        let made = try await loaded(["settings.set": [.fixture("settings.set/missing-checkout.json")]])
        made.model.edit(.checkoutPath, text: "/Users/mike/projects/Nowhere")
        await made.model.save(.checkoutPath)
        #expect(made.model.drafts[.checkoutPath]?.state == .refused("That folder does not exist."))
        #expect(
            made.router.params(of: "settings.set")
                == [
                    .object([
                        "field": .string("checkout_path"), "value": .string("/Users/mike/projects/Nowhere"),
                    ])
                ])
        #expect(await made.reloads.value == 0)
    }

    @Test func aSavedCheckoutReloadsTheJobsOnce() async throws {
        let moved = try FixtureRouter.fixtureResult(SettingsFixtures.defaults)
            .replacing("checkout_path", with: .string("/Users/mike/other"))
        let made = try await loaded(["settings.set": [.ok(moved)]])
        made.model.edit(.checkoutPath, text: "/Users/mike/other")
        await made.model.save(.checkoutPath)
        #expect(await made.reloads.value == 1)
        #expect(made.model.text(for: .checkoutPath) == "/Users/mike/other")
        #expect(made.model.drafts[.checkoutPath] == nil)
    }

    @Test func nothingIsSentForBartleby() async throws {
        let made = try await loaded(["settings.set": [.fixture("settings.set/mac-limit.json")]])
        made.model.edit(.runLimitMac, text: "3")
        await made.model.save(.runLimitMac)
        for params in made.router.params(of: "settings.set") {
            #expect(params["field"] != .string("run_limit_bartleby"))
            #expect(!(params.stringifiedKeys.contains { $0.lowercased().contains("bartleby") }))
        }
    }

    @Test func bartlebyIsFixedTextNotAnEngineValue() {
        #expect(SettingsText.bartlebyOneAtATime == "Bartleby: one task at a time")
    }

    @Test func aBrokenSettingsFileFailsWithTheEnginesMessage() async throws {
        let message = "settings.json is invalid at /run_limits: expected an object"
        let made = try rig(["settings.get": [.error(code: "engine_error", message: message, field: nil)]])
        await made.model.refresh()
        #expect(made.model.settings == .failed(message))
    }

    @Test func aCancelledRefreshKeepsTheLoadedSettings() async throws {
        let made = try await loaded()
        let before = made.model.settings
        made.router.replace("settings.get", with: [.silent])
        let task = Task { await made.model.refresh() }
        await settle { made.router.count(of: "settings.get") == 2 }
        task.cancel()
        await task.value
        #expect(made.model.settings == before)
    }

    @Test func typingTheEngineValueBackRemovesTheDraft() async throws {
        let made = try await loaded()
        made.model.edit(.runLimitMac, text: "3")
        made.model.edit(.runLimitMac, text: "2")
        #expect(made.model.drafts[.runLimitMac] == nil)
    }

    @Test func revertAndClearDropDrafts() async throws {
        let made = try await loaded()
        made.model.edit(.runLimitMac, text: "3")
        made.model.edit(.checkoutPath, text: "/x")
        made.model.revert(.runLimitMac)
        #expect(made.model.drafts[.runLimitMac] == nil)
        made.model.clearDrafts()
        #expect(made.model.drafts.isEmpty)
    }
}

extension JSONValue {
    fileprivate var stringifiedKeys: [String] {
        switch self {
        case .object(let members): return members.keys.map { $0 } + members.values.flatMap(\.stringifiedKeys)
        case .array(let items): return items.flatMap(\.stringifiedKeys)
        default: return []
        }
    }
}
