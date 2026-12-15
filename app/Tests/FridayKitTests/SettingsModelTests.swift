import Foundation
import Testing

@testable import FridayKit

@MainActor
@Suite struct SettingsModelTests {
    private struct Rig {
        let router: FixtureRouter
        let server: FakeEngineServer
        let loop: RefreshLoop
        let hold: Hold
        let model: SettingsModel
    }

    private func rig(extra: [String: [FixtureReply]] = [:]) throws -> Rig {
        var table: [String: [FixtureReply]] = [
            "jobs.list": [.fixture(SettingsFixtures.allJobs)], "settings.get": [.fixture(SettingsFixtures.defaults)],
        ]
        for (method, replies) in extra { table[method] = replies }
        let router = FixtureRouter(table)
        let server = try FakeEngineServer(reply: router.handler)
        let hold = Hold()
        let loop = RefreshLoop(sleep: { _ in await hold.wait() })
        let model = SettingsModel(client: fixtureClient(server), refresh: loop)
        return Rig(router: router, server: server, loop: loop, hold: hold, model: model)
    }

    private func tick(_ rig: Rig) async {
        let before = await rig.hold.arrivals
        await rig.hold.release()
        await settle { await rig.hold.arrivals > before }
    }

    @Test func nothingIsRequestedWhileTheWindowIsClosed() async throws {
        let made = try rig()
        made.loop.start()
        await settle { await made.hold.arrivals >= 1 }
        await tick(made)
        await tick(made)
        #expect(made.router.requests.isEmpty)
        made.loop.stop()
        await made.hold.release()
    }

    @Test func openingTheWindowRefreshesJobsThenEngineSettings() async throws {
        let made = try rig()
        made.model.activate()
        await settle {
            if case .loaded = made.model.engine.settings { return true }
            return false
        }
        #expect(made.router.methods == ["jobs.list", "settings.get"])
        #expect(made.model.isActive)
        if case .loaded = made.model.jobs.jobs {} else { Issue.record("jobs not loaded") }
        if case .loaded = made.model.engine.settings {} else { Issue.record("settings not loaded") }
    }

    @Test func everyTickWhileOpenRefreshesBoth() async throws {
        let made = try rig()
        made.loop.start()
        await settle { await made.hold.arrivals >= 1 }
        made.model.activate()
        await settle { !made.loop.isTicking && made.loop.tickCount == 2 }
        #expect(made.router.count(of: "jobs.list") == 1)
        #expect(made.router.count(of: "settings.get") == 1)
        await tick(made)
        #expect(made.loop.tickCount == 3)
        #expect(made.router.count(of: "jobs.list") == 2)
        #expect(made.router.count(of: "settings.get") == 2)
        await tick(made)
        #expect(made.loop.tickCount == 4)
        #expect(made.router.count(of: "jobs.list") == 3)
        #expect(made.router.count(of: "settings.get") == 3)
        made.loop.stop()
        await made.hold.release()
    }

    @Test func closingTheWindowClearsDraftsAndStopsRequests() async throws {
        let made = try rig()
        made.loop.start()
        await settle { await made.hold.arrivals >= 1 }
        made.model.activate()
        await settle { made.router.count(of: "settings.get") == 1 }
        made.model.jobs.edit(JobFieldKey(job: .reviews, field: .schedule), text: "0 8 1-5")
        made.model.engine.edit(.runLimitMac, text: "3")
        #expect(!made.model.jobs.drafts.isEmpty)
        made.model.deactivate()
        #expect(made.model.jobs.drafts.isEmpty)
        #expect(made.model.engine.drafts.isEmpty)
        #expect(!made.model.isActive)
        try? await Task.sleep(for: .milliseconds(100))
        let sent = made.router.requests.count
        await tick(made)
        #expect(made.router.requests.count == sent)
        made.loop.stop()
        await made.hold.release()
    }

    @Test func reopeningShowsTheEnginesValuesNotTheOldDraft() async throws {
        let made = try rig()
        made.model.activate()
        await settle { made.router.count(of: "settings.get") == 1 }
        made.model.engine.edit(.runLimitMac, text: "9")
        made.model.deactivate()
        made.model.activate()
        await settle { made.router.count(of: "settings.get") == 2 }
        #expect(made.model.engine.text(for: .runLimitMac) == "2")
    }

    @Test func savingTheCheckoutReloadsTheJobsOnce() async throws {
        let moved = try FixtureRouter.fixtureResult(SettingsFixtures.defaults)
            .replacing("checkout_path", with: .string("/Users/mike/other"))
        let made = try rig(extra: ["settings.set": [.ok(moved)]])
        made.model.activate()
        await settle { made.router.count(of: "settings.get") == 1 }
        made.model.engine.edit(.checkoutPath, text: "/Users/mike/other")
        await made.model.engine.save(.checkoutPath)
        await settle { made.router.count(of: "jobs.list") == 2 }
        try? await Task.sleep(for: .milliseconds(100))
        #expect(made.router.count(of: "jobs.list") == 2)
    }

    @Test func changingTheReviewsScheduleEndToEnd() async throws {
        let runs = ["2026-12-14T15:30:00.000Z", "2026-12-15T15:30:00.000Z", "2026-12-16T15:30:00.000Z"]
        let saved = try SettingsFixtures.job("reviews")
            .replacing(["settings", "schedule"], with: .string("30 7 1-5"))
            .replacing("next_runs", with: .array(runs.map { .string($0) }))
        let made = try rig(extra: [
            "jobs.checkField": [.ok(SettingsFixtures.runs(runs))], "jobs.setField": [.ok(saved)],
        ])
        let key = JobFieldKey(job: .reviews, field: .schedule)
        made.model.activate()
        await settle { made.router.count(of: "settings.get") == 1 }
        made.model.jobs.edit(key, text: "30 7 1-5")
        await settle {
            if case .accepted = made.model.jobs.drafts[key]?.state { return true }
            return false
        }
        await made.model.jobs.save(key)
        #expect(made.router.methods == ["jobs.list", "settings.get", "jobs.checkField", "jobs.setField"])
        let params = made.router.requests.suffix(2).map(\.params)
        #expect(params[0] == params[1])
        #expect(made.model.jobs.text(for: key) == "30 7 1-5")
        #expect(made.model.jobs.drafts[key] == nil)
        let view = try #require(made.model.jobs.selectedJob)
        let zone = try #require(TimeZone(identifier: "America/Los_Angeles"))
        let lines = JobDisplay.runLines(view.nextRuns, timeZone: zone, locale: Locale(identifier: "en_US"))
        #expect(lines.first?.contains("7:30") == true)
    }

    @Test func nothingIsWrittenToUserDefaults() async throws {
        let marker = "0 \(UUID().uuidString.prefix(6)) 1-5"
        let made = try rig(extra: [
            "jobs.checkField": [.ok(SettingsFixtures.runs([]))],
            "jobs.setField": [.error(code: "invalid_value", message: "no", field: nil)],
        ])
        made.model.activate()
        await settle { made.router.count(of: "settings.get") == 1 }
        let key = JobFieldKey(job: .reviews, field: .schedule)
        made.model.jobs.edit(key, text: marker)
        await made.model.jobs.save(key)
        made.model.engine.edit(.checkoutPath, text: marker)
        made.model.deactivate()
        let stored = String(describing: UserDefaults.standard.dictionaryRepresentation())
        #expect(!stored.contains(marker))
    }
}
