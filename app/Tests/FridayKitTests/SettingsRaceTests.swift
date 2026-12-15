import Foundation
import Testing

@testable import FridayKit

@MainActor
@Suite struct SettingsRaceTests {
    private let schedule = JobFieldKey(job: .reviews, field: .schedule)
    private let runs = SettingsFixtures.runs(["2026-12-14T18:00:00.000Z"])

    private func savingRig(failing: Bool) async throws -> (JobsRig, ReplyGate, Task<Void, Never>) {
        let gate = ReplyGate()
        let saved = try SettingsFixtures.job("reviews").replacing(["settings", "schedule"], with: .string("0 8 1-5"))
        let reply: FixtureReply =
            failing ? .gatedError(gate, code: "invalid_value", message: "old refusal") : .gated(gate, saved)
        let rig = try JobsRig([
            "jobs.list": [.fixture(SettingsFixtures.allJobs)], "jobs.checkField": [.ok(runs)], "jobs.setField": [reply],
        ])
        await rig.model.refresh()
        rig.model.edit(schedule, text: "0 8 1-5")
        await settle { if case .accepted = rig.model.drafts[schedule]?.state { return true } else { return false } }
        let save = Task { await rig.model.save(schedule) }
        await settle { rig.model.drafts[schedule]?.state == .saving }
        return (rig, gate, save)
    }

    @Test func textTypedAfterReopeningSurvivesAnOlderSaveThatSucceeds() async throws {
        let (rig, gate, save) = try await savingRig(failing: false)
        rig.model.clearDrafts()
        rig.model.edit(schedule, text: "0 9 1-5")
        gate.open()
        await save.value
        #expect(rig.model.drafts[schedule]?.text == "0 9 1-5")
    }

    @Test func textTypedAfterReopeningIsNotMarkedWithAnOlderRefusal() async throws {
        let (rig, gate, save) = try await savingRig(failing: true)
        rig.model.clearDrafts()
        rig.model.edit(schedule, text: "0 9 1-5")
        gate.open()
        await save.value
        #expect(rig.model.drafts[schedule]?.text == "0 9 1-5")
        #expect(rig.model.drafts[schedule]?.state != .refused("old refusal"))
    }

    @Test func typingTheEngineValueBackDuringASaveDoesNotDropTheSavingDraft() async throws {
        let (rig, gate, save) = try await savingRig(failing: false)
        rig.model.edit(schedule, text: FieldText.value(rig.model.selectedJob?.settings, .schedule))
        #expect(rig.model.drafts[schedule]?.state == .saving)
        rig.model.edit(schedule, text: "0 9 1-5")
        gate.open()
        await save.value
        #expect(rig.model.drafts[schedule]?.text == "0 9 1-5")
    }

    @Test func aSaveThatFailsAfterTheWindowClosedStillShowsItsMessage() async throws {
        let (rig, gate, save) = try await savingRig(failing: true)
        rig.model.clearDrafts()
        #expect(rig.model.drafts[schedule]?.state == .saving)
        gate.open()
        await save.value
        #expect(rig.model.drafts[schedule]?.state == .refused("old refusal"))
    }

    @Test func anEngineSaveThatFailsAfterTheWindowClosedStillShowsItsMessage() async throws {
        let gate = ReplyGate()
        let router = FixtureRouter([
            "settings.get": [.fixture(SettingsFixtures.defaults)],
            "settings.set": [.gatedError(gate, code: "invalid_value", message: "too many")],
        ])
        let server = try FakeEngineServer(reply: router.handler)
        let model = EngineSettingsModel(client: fixtureClient(server), checkoutChanged: {})
        await model.refresh()
        model.edit(.runLimitMac, text: "99")
        let save = Task { await model.save(.runLimitMac) }
        await settle { model.drafts[.runLimitMac]?.state == .saving }
        model.clearDrafts()
        model.edit(.runLimitMac, text: "2")
        #expect(model.drafts[.runLimitMac]?.state == .saving)
        model.edit(.runLimitMac, text: "5")
        gate.open()
        await save.value
        #expect(model.drafts[.runLimitMac]?.text == "5")
        #expect(model.drafts[.runLimitMac]?.state != .refused("too many"))
    }

    private func view(folder: String, file: String) throws -> JobView {
        let json = try SettingsFixtures.job("reviews").replacing("folder", with: .string(folder))
            .replacing("job_file", with: .string(file))
        return try ContractCoding.decoder().decode(JobView.self, from: json.data())
    }

    private func openRig(checkout: String?) async throws -> JobsRig {
        let rig = try JobsRig(["jobs.list": [.fixture(SettingsFixtures.allJobs)]])
        rig.model.checkoutPath = { checkout }
        return rig
    }

    @Test func aFolderOutsideTheJobsFolderIsNeverOpened() async throws {
        let rig = try await openRig(checkout: "/Users/mike/projects/Friday")
        let bad = try view(folder: "/Applications/Calculator.app", file: "/Applications/Calculator.app/job.md")
        rig.model.showFolder(bad)
        rig.model.editPrompt(bad)
        #expect(rig.model.openError == SettingsText.outsideJobsFolder(.reviews))
        #expect(rig.opener.folders.isEmpty && rig.opener.files.isEmpty)
    }

    @Test func aFileThatIsNotJobMdIsNeverOpened() async throws {
        let rig = try await openRig(checkout: "/Users/mike/projects/Friday")
        let bad = try view(
            folder: "/Users/mike/projects/Friday/jobs/reviews",
            file: "/Users/mike/projects/Friday/jobs/reviews/run.command")
        rig.model.editPrompt(bad)
        #expect(rig.model.openError == SettingsText.outsideJobsFolder(.reviews))
        #expect(rig.opener.files.isEmpty)
    }

    @Test func aJobFolderThatIsASymlinkOutOfTheCheckoutIsNeverOpened() async throws {
        let temp = try TempFolder()
        let elsewhere = temp.url.appendingPathComponent("elsewhere", isDirectory: true)
        let jobs = temp.url.appendingPathComponent("jobs", isDirectory: true)
        try FileManager.default.createDirectory(at: elsewhere, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: jobs, withIntermediateDirectories: true)
        let link = jobs.appendingPathComponent("reviews")
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: elsewhere)
        let rig = try await openRig(checkout: temp.url.path)
        let bad = try view(folder: link.path, file: link.appendingPathComponent("job.md").path)
        rig.model.showFolder(bad)
        #expect(rig.model.openError == SettingsText.outsideJobsFolder(.reviews))
        #expect(rig.opener.folders.isEmpty)
    }

    @Test func theRealJobFolderIsOpened() async throws {
        let rig = try await openRig(checkout: "/Users/mike/projects/Friday")
        let good = try view(
            folder: "/Users/mike/projects/Friday/jobs/reviews", file: "/Users/mike/projects/Friday/jobs/reviews/job.md")
        rig.model.showFolder(good)
        rig.model.editPrompt(good)
        #expect(rig.model.openError == nil)
        #expect(rig.opener.folders.count == 1 && rig.opener.files.count == 1)
    }

    @Test func nothingIsOpenedBeforeTheCheckoutIsKnown() async throws {
        let rig = try await openRig(checkout: nil)
        let good = try view(
            folder: "/Users/mike/projects/Friday/jobs/reviews", file: "/Users/mike/projects/Friday/jobs/reviews/job.md")
        rig.model.showFolder(good)
        #expect(rig.model.openError == SettingsText.checkoutUnknown)
        #expect(rig.opener.folders.isEmpty)
    }

    @Test func aMdFileIsRequiredToOpenInTheEditor() throws {
        let temp = try TempFolder()
        let file = try temp.write("job.txt", "x")
        #expect(throws: OpenFailure(message: "\(file.path) is not a .md file.")) {
            try WorkspaceJobFolderOpener().openInEditor(file)
        }
    }

    @Test func aFolderWithDotDotSegmentsThatEscapesTheJobsFolderIsNeverOpened() async throws {
        let rig = try await openRig(checkout: "/Users/mike/projects/Friday")
        for folder in [
            "/Users/mike/projects/Friday/jobs/reviews/../../../../Applications",
            "/Users/mike/projects/Friday/jobs/../jobs/pipelines",
            "/Users/mike/projects/Friday/jobs/reviews/../../..",
        ] {
            let bad = try view(folder: folder, file: folder + "/job.md")
            rig.model.showFolder(bad)
            rig.model.editPrompt(bad)
            #expect(rig.model.openError == SettingsText.outsideJobsFolder(.reviews))
        }
        #expect(rig.opener.folders.isEmpty && rig.opener.files.isEmpty)
    }

    @Test(arguments: ["../x", "reviews/../x", "a/b", "..", "/etc"])
    func aJobKeyWithDotDotOrSlashIsNotAJobKey(_ raw: String) {
        #expect(JobKey(rawValue: raw) == nil)
        #expect(throws: (any Error).self) {
            try ContractCoding.decoder().decode(JobKey.self, from: Data("\"\(raw)\"".utf8))
        }
    }
}
