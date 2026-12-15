import Foundation
import Testing

@testable import FridayKit

@MainActor
@Suite struct JobSettingsModelTests {
    private let schedule = JobFieldKey(job: .reviews, field: .schedule)
    private let runsA = ["2026-12-14T18:00:00.000Z", "2026-12-14T20:00:00.000Z", "2026-12-14T22:00:00.000Z"]
    private let runsB = ["2026-12-14T15:30:00.000Z", "2026-12-15T15:30:00.000Z", "2026-12-16T15:30:00.000Z"]

    private func loaded(
        _ extra: [String: [FixtureReply]] = [:], sleep: @escaping RefreshLoop.Sleeper = { _ in }
    ) async throws -> JobsRig {
        var table: [String: [FixtureReply]] = ["jobs.list": [.fixture(SettingsFixtures.allJobs)]]
        for (method, replies) in extra { table[method] = replies }
        let rig = try JobsRig(table, sleep: sleep)
        await rig.model.refresh()
        return rig
    }

    private func job(_ model: JobSettingsModel, _ key: JobKey) throws -> JobView {
        guard case .loaded(let views) = model.jobs else { throw FixtureError.badShape("not loaded") }
        return try #require(views.first { $0.key == key })
    }

    private func isAccepted(_ state: DraftState?) -> Bool {
        if case .accepted = state { return true }
        return false
    }

    private func isRefused(_ state: DraftState?) -> Bool {
        if case .refused = state { return true }
        return false
    }

    @Test func theListLoadsInTheEnginesOrderAndSelectsTheFirstJob() async throws {
        let rig = try await loaded()
        guard case .loaded(let views) = rig.model.jobs else {
            Issue.record("not loaded")
            return
        }
        #expect(views.map(\.key) == [.reviews, .mrComments, .pipelines, .rebases, .adHoc])
        #expect(rig.model.selection == .reviews)
        #expect(rig.model.selectedJob?.key == .reviews)
    }

    @Test func aSelectionThatStillExistsSurvivesARefresh() async throws {
        let rig = try await loaded()
        rig.model.selection = .rebases
        await rig.model.refresh()
        #expect(rig.model.selection == .rebases)
    }

    @Test func adHocOffersOnlyModeModelAndBudget() async throws {
        let rig = try await loaded()
        #expect(try job(rig.model, .adHoc).editableFields == [.mode, .model, .budgetUsd])
    }

    @Test func aJobWithNoGoodVersionHasNoSettingsButStaysEditable() async throws {
        let rig = try JobsRig(["jobs.list": [.fixture(SettingsFixtures.noGoodVersion)]])
        await rig.model.refresh()
        let view = try job(rig.model, .reviews)
        #expect(view.settings == nil)
        #expect(view.problem != nil)
        #expect(view.editableFields.count == 6)
        for field in JobField.allCases {
            #expect(rig.model.text(for: JobFieldKey(job: .reviews, field: field)) == "")
        }
    }

    @Test func typingChecksOnlyAfterTheFourHundredMillisecondPause() async throws {
        let hold = Hold()
        let waits = Recorder<Duration>()
        let rig = try await loaded(
            ["jobs.checkField": [.ok(SettingsFixtures.runs(runsA))]],
            sleep: { duration in
                await waits.add(duration)
                await hold.wait()
            })
        rig.model.edit(schedule, text: "0 8 1-5")
        await settle { await waits.items.count == 1 }
        #expect(await waits.items == [.milliseconds(400)])
        #expect(JobSettingsModel.checkDelay == .milliseconds(400))
        #expect(rig.router.count(of: "jobs.checkField") == 0)
        #expect(draftState(rig.model, schedule) == .editing)
        await hold.release()
        await settle { isAccepted(draftState(rig.model, schedule)) }
        #expect(draftState(rig.model, schedule) == .accepted(nextRuns: try SettingsFixtures.timestamps(runsA)))
    }

    @Test func theCheckSendsTheJobFieldAndTheTypedValue() async throws {
        let rig = try await loaded(["jobs.checkField": [.fixture("jobs.checkField/schedule.json")]])
        rig.model.edit(schedule, text: "0 */2 * * *")
        await settle { isAccepted(draftState(rig.model, schedule)) }
        let params = try #require(rig.router.params(of: "jobs.checkField").first)
        #expect(
            params
                == .object(["job": .string("reviews"), "field": .string("schedule"), "value": .string("0 */2 * * *")]))
        #expect(
            draftState(rig.model, schedule)
                == .accepted(
                    nextRuns: try SettingsFixtures.timestamps([
                        "2026-12-14T18:00:00.000Z", "2026-12-14T20:00:00.000Z", "2026-12-14T22:00:00.000Z",
                    ])))
        #expect(rig.router.count(of: "jobs.setField") == 0)
    }

    @Test func quickTypingSendsOneCheckForTheLastText() async throws {
        let hold = Hold()
        let rig = try await loaded(
            ["jobs.checkField": [.ok(SettingsFixtures.runs(runsA))]], sleep: { _ in await hold.wait() })
        rig.model.edit(schedule, text: "0 8")
        rig.model.edit(schedule, text: "0 8 1")
        rig.model.edit(schedule, text: "0 8 1-5")
        await settle { await hold.arrivals == 3 }
        await hold.release()
        await hold.release()
        await hold.release()
        await settle { isAccepted(draftState(rig.model, schedule)) }
        try? await Task.sleep(for: .milliseconds(100))
        let sent = rig.router.params(of: "jobs.checkField")
        #expect(sent.count == 1)
        #expect(sent.first?["value"] == .string("0 8 1-5"))
    }

    @Test func theEnginesMessageIsShownExactly() async throws {
        let message = "Invalid value for minute: 61"
        let rig = try await loaded(
            ["jobs.checkField": [.error(code: "invalid_value", message: message, field: "schedule")]])
        rig.model.edit(schedule, text: "61 * * * *")
        await settle { isRefused(draftState(rig.model, schedule)) }
        #expect(draftState(rig.model, schedule) == .refused(message))
        #expect(rig.router.count(of: "jobs.setField") == 0)
    }

    @Test func anUnreachableEngineDuringACheckIsSaidPlainly() async throws {
        let rig = try JobsRig(["jobs.list": [.fixture(SettingsFixtures.allJobs)]])
        await rig.model.refresh()
        rig.server.stop()
        rig.model.edit(schedule, text: "0 8 1-5")
        await settle { isRefused(draftState(rig.model, schedule)) }
        #expect(draftState(rig.model, schedule) == .refused(SettingsText.engineUnreachable))
    }

    @Test func aCheckAnsweredForOlderTextIsDropped() async throws {
        let gate = ReplyGate()
        let rig = try await loaded([
            "jobs.checkField": [.gated(gate, SettingsFixtures.runs(runsA)), .ok(SettingsFixtures.runs(runsB))]
        ])
        rig.model.edit(schedule, text: "0 8 * * *")
        await settle { rig.router.count(of: "jobs.checkField") == 1 }
        rig.model.edit(schedule, text: "0 9 * * *")
        gate.open()
        await settle { isAccepted(draftState(rig.model, schedule)) }
        try? await Task.sleep(for: .milliseconds(150))
        #expect(rig.model.text(for: schedule) == "0 9 * * *")
        #expect(draftState(rig.model, schedule) == .accepted(nextRuns: try SettingsFixtures.timestamps(runsB)))
        #expect(rig.router.params(of: "jobs.checkField").last?["value"] == .string("0 9 * * *"))
    }

    @Test func aStaleRefusalNeverLandsOnNewerText() async throws {
        let gate = ReplyGate()
        let rig = try await loaded([
            "jobs.checkField": [.gated(gate, .null), .ok(SettingsFixtures.runs(runsB))]
        ])
        rig.model.edit(schedule, text: "x")
        await settle { rig.router.count(of: "jobs.checkField") == 1 }
        rig.model.edit(schedule, text: "0 9 * * *")
        gate.open()
        await settle { isAccepted(draftState(rig.model, schedule)) }
        #expect(draftState(rig.model, schedule) == .accepted(nextRuns: try SettingsFixtures.timestamps(runsB)))
    }

    @Test func typingTheEngineValueBackRemovesTheDraftAndSendsNothing() async throws {
        let rig = try await loaded(["jobs.checkField": [.ok(SettingsFixtures.runs(runsA))]])
        rig.model.edit(schedule, text: "0 8 1-5")
        await settle { isAccepted(draftState(rig.model, schedule)) }
        let sent = rig.router.count(of: "jobs.checkField")
        rig.model.edit(schedule, text: "*/15 * * * *")
        #expect(rig.model.drafts[schedule] == nil)
        try? await Task.sleep(for: .milliseconds(100))
        #expect(rig.router.count(of: "jobs.checkField") == sent)
        #expect(rig.model.text(for: schedule) == "*/15 * * * *")
    }

    @Test func revertDropsTheDraft() async throws {
        let rig = try await loaded(["jobs.checkField": [.ok(SettingsFixtures.runs(runsA))]])
        rig.model.edit(schedule, text: "0 8 1-5")
        rig.model.revert(schedule)
        #expect(rig.model.drafts[schedule] == nil)
        #expect(rig.model.text(for: schedule) == "*/15 * * * *")
    }

    @Test func savingAScheduleSendsOneSetFieldAndShowsTheReturnedView() async throws {
        let saved = try SettingsFixtures.job("reviews")
            .replacing(["settings", "schedule"], with: .string("30 7 1-5"))
            .replacing("next_runs", with: .array(runsB.map { .string($0) }))
        let rig = try await loaded([
            "jobs.checkField": [.ok(SettingsFixtures.runs(runsB))], "jobs.setField": [.ok(saved)],
        ])
        rig.model.edit(schedule, text: "30 7 1-5")
        await settle { isAccepted(draftState(rig.model, schedule)) }
        await rig.model.save(schedule)
        let sent = rig.router.params(of: "jobs.setField")
        #expect(sent.count == 1)
        #expect(
            sent.first
                == .object(["job": .string("reviews"), "field": .string("schedule"), "value": .string("30 7 1-5")]))
        #expect(rig.model.drafts[schedule] == nil)
        #expect(rig.model.text(for: schedule) == "30 7 1-5")
        #expect(try job(rig.model, .reviews).nextRuns == SettingsFixtures.timestamps(runsB))
    }

    @Test func aRefusedSaveKeepsTheTextAndShowsTheEnginesMessage() async throws {
        let rig = try await loaded([
            "jobs.checkField": [.ok(SettingsFixtures.runs(runsA))],
            "jobs.setField": [.fixture("jobs.setField/bad-cron.json")],
        ])
        let before = rig.model.jobs
        rig.model.edit(schedule, text: "61 * * * *")
        await settle { isAccepted(draftState(rig.model, schedule)) }
        await rig.model.save(schedule)
        #expect(draftState(rig.model, schedule) == .refused("Minute must be between 0 and 59."))
        #expect(rig.model.text(for: schedule) == "61 * * * *")
        #expect(rig.model.jobs == before)
    }

    @Test func saveStillAsksTheEngineAfterARefusedCheck() async throws {
        let rig = try await loaded([
            "jobs.checkField": [.error(code: "invalid_value", message: "no", field: "schedule")],
            "jobs.setField": [.fixture("jobs.setField/bad-cron.json")],
        ])
        rig.model.edit(schedule, text: "61 * * * *")
        await settle { isRefused(draftState(rig.model, schedule)) }
        await rig.model.save(schedule)
        #expect(rig.router.count(of: "jobs.setField") == 1)
        #expect(draftState(rig.model, schedule) == .refused("Minute must be between 0 and 59."))
    }

    @Test func aScheduleForAdHocIsRefusedWithTheEnginesText() async throws {
        let key = JobFieldKey(job: .adHoc, field: .schedule)
        let rig = try await loaded([
            "jobs.checkField": [.ok(SettingsFixtures.runs([]))],
            "jobs.setField": [.fixture("jobs.setField/ad-hoc-schedule.json")],
        ])
        rig.model.edit(key, text: "0 * * * *")
        await rig.model.save(key)
        #expect(draftState(rig.model, key) == .refused("Ask Friday runs on demand and has no schedule."))
    }

    @Test func aBudgetThatIsNotANumberSendsNothing() async throws {
        let key = JobFieldKey(job: .reviews, field: .budgetUsd)
        let rig = try await loaded()
        rig.model.edit(key, text: "abc")
        await rig.model.save(key)
        #expect(draftState(rig.model, key) == .refused(SettingsText.enterDollars))
        #expect(rig.router.count(of: "jobs.checkField") == 0)
        #expect(rig.router.count(of: "jobs.setField") == 0)
    }

    @Test func aBudgetIsSentAsANumber() async throws {
        let key = JobFieldKey(job: .reviews, field: .budgetUsd)
        let saved = try SettingsFixtures.job("reviews").replacing(["settings", "budget_usd"], with: .number(7.5))
        let rig = try await loaded([
            "jobs.checkField": [.ok(SettingsFixtures.runs(runsA))], "jobs.setField": [.ok(saved)],
        ])
        rig.model.edit(key, text: "$7.5")
        await rig.model.save(key)
        #expect(rig.router.params(of: "jobs.setField").first?["value"] == .number(7.5))
        #expect(rig.model.text(for: key) == "7.5")
    }

    @Test func aSecondSaveWhileSavingIsIgnored() async throws {
        let gate = ReplyGate()
        let saved = try SettingsFixtures.job("reviews").replacing(["settings", "schedule"], with: .string("0 8 1-5"))
        let rig = try await loaded([
            "jobs.checkField": [.ok(SettingsFixtures.runs(runsA))], "jobs.setField": [.gated(gate, saved)],
        ])
        rig.model.edit(schedule, text: "0 8 1-5")
        await settle { isAccepted(draftState(rig.model, schedule)) }
        let first = Task { await rig.model.save(schedule) }
        await settle { draftState(rig.model, schedule) == .saving }
        await rig.model.save(schedule)
        gate.open()
        await first.value
        #expect(rig.router.count(of: "jobs.setField") == 1)
    }

    @Test func aPickerChoiceSavesAtOnceAndShowsTheReturnedView() async throws {
        let saved = try SettingsFixtures.job("reviews").replacing(["settings", "mode"], with: .string("live"))
        let rig = try await loaded(["jobs.setField": [.ok(saved)]])
        await rig.model.choose(.mode(.reviews, .live))
        #expect(
            rig.router.params(of: "jobs.setField")
                == [.object(["job": .string("reviews"), "field": .string("mode"), "value": .string("live")])])
        #expect(try job(rig.model, .reviews).settings?.mode == .live)
        #expect(rig.model.choiceErrors.isEmpty)
        #expect(rig.model.pendingChoices.isEmpty)
        #expect(rig.router.count(of: "jobs.checkField") == 0)
    }

    @Test func theEnabledPickerSendsABoolean() async throws {
        let saved = try SettingsFixtures.job("reviews").replacing(["settings", "enabled"], with: .bool(false))
        let rig = try await loaded(["jobs.setField": [.ok(saved)]])
        await rig.model.choose(.enabled(.reviews, false))
        #expect(rig.router.params(of: "jobs.setField").first?["value"] == .bool(false))
        #expect(try job(rig.model, .reviews).settings?.enabled == false)
    }

    @Test func aFailedChoiceKeepsTheOldValueAndShowsTheError() async throws {
        let rig = try await loaded([
            "jobs.setField": [.error(code: "not_allowed", message: "Not allowed right now.", field: "mode")]
        ])
        await rig.model.choose(.mode(.reviews, .live))
        let key = JobFieldKey(job: .reviews, field: .mode)
        #expect(rig.model.choiceErrors[key] == "Not allowed right now.")
        #expect(try job(rig.model, .reviews).settings?.mode == .dryRun)
        #expect(rig.model.pendingChoices.isEmpty)
    }

    @Test func aRefreshNeverOverwritesWhatIsBeingTyped() async throws {
        let hold = Hold()
        let rig = try await loaded(sleep: { _ in await hold.wait() })
        rig.model.edit(schedule, text: "0 9 ")
        await rig.model.refresh()
        #expect(rig.model.text(for: schedule) == "0 9 ")
        await hold.release()
    }

    @Test func aCancelledRefreshKeepsTheLoadedJobs() async throws {
        let rig = try await loaded()
        let before = rig.model.jobs
        rig.router.replace("jobs.list", with: [.silent])
        let task = Task { await rig.model.refresh() }
        await settle { rig.router.count(of: "jobs.list") == 2 }
        task.cancel()
        await task.value
        #expect(rig.model.jobs == before)
    }

    @Test func noEngineMeansUnreachable() async throws {
        let client = EngineClient(
            transport: UnixSocketTransport(path: "/tmp/no-such-\(UUID().uuidString.prefix(6)).sock"),
            socketPath: "/tmp/no-such.sock")
        let model = JobSettingsModel(client: client, opener: RecordingOpener(), sleep: { _ in })
        await model.refresh()
        #expect(model.jobs == .unreachable)
    }

    @Test func editPromptOpensTheJobFile() async throws {
        let rig = try await loaded()
        let view = try job(rig.model, .reviews)
        rig.model.editPrompt(view)
        #expect(rig.opener.files == [URL(fileURLWithPath: view.jobFile)])
        #expect(rig.opener.folders.isEmpty)
        #expect(rig.model.openError == nil)
    }

    @Test func showFolderOpensTheJobFolder() async throws {
        let rig = try await loaded()
        let view = try job(rig.model, .reviews)
        rig.model.showFolder(view)
        #expect(rig.opener.folders == [URL(fileURLWithPath: view.folder, isDirectory: true)])
        #expect(rig.opener.files.isEmpty)
    }

    @Test func anOpenerFailureIsShownAndTheNextSuccessClearsIt() async throws {
        let rig = try await loaded()
        let view = try job(rig.model, .reviews)
        rig.opener.failure = OpenFailure(message: "x is missing.")
        rig.model.editPrompt(view)
        #expect(rig.model.openError == "x is missing.")
        rig.opener.failure = nil
        rig.model.showFolder(view)
        #expect(rig.model.openError == nil)
    }

    @Test func clearingDropsEverythingAndALateCheckNeverLands() async throws {
        let gate = ReplyGate()
        let rig = try await loaded([
            "jobs.checkField": [.gated(gate, SettingsFixtures.runs(runsA))],
            "jobs.setField": [.error(code: "not_allowed", message: "no", field: nil)],
        ])
        rig.model.edit(schedule, text: "0 8 1-5")
        await settle { rig.router.count(of: "jobs.checkField") == 1 }
        await rig.model.choose(.mode(.reviews, .live))
        rig.opener.failure = OpenFailure(message: "gone")
        rig.model.editPrompt(try job(rig.model, .reviews))
        rig.model.clearDrafts()
        gate.open()
        try? await Task.sleep(for: .milliseconds(150))
        #expect(rig.model.drafts.isEmpty)
        #expect(rig.model.choiceErrors.isEmpty)
        #expect(rig.model.openError == nil)
    }
}
