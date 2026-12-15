import Foundation
import Testing

@testable import FridayKit

@MainActor
@Suite struct JobFolderOpenerTests {
    @Test func aMissingFileIsReportedWithoutOpeningAnything() throws {
        let folder = try TempFolder()
        let file = folder.url.appendingPathComponent("job.md")
        #expect(throws: OpenFailure(message: "\(file.path) is missing.")) {
            try WorkspaceJobFolderOpener().openInEditor(file)
        }
    }

    @Test func aFolderPassedAsTheFileIsReportedMissing() throws {
        let folder = try TempFolder()
        #expect(throws: OpenFailure(message: "\(folder.url.path) is missing.")) {
            try WorkspaceJobFolderOpener().openInEditor(folder.url)
        }
    }

    @Test func aMissingFolderIsReportedMissing() throws {
        let folder = try TempFolder()
        let missing = folder.url.appendingPathComponent("nope", isDirectory: true)
        #expect(throws: OpenFailure(message: "\(missing.path) is missing.")) {
            try WorkspaceJobFolderOpener().showInFinder(missing)
        }
    }

    @Test func aFilePassedAsTheFolderIsReportedMissing() throws {
        let folder = try TempFolder()
        let file = try folder.write("job.md", "x")
        #expect(throws: OpenFailure(message: "\(file.path) is missing.")) {
            try WorkspaceJobFolderOpener().showInFinder(file)
        }
    }

    @Test func existingTargetsPassTheExistenceCheck() throws {
        let folder = try TempFolder()
        let file = try folder.write("job.md", "x")
        let opener = WorkspaceJobFolderOpener()
        try opener.requireExisting(file, directory: false)
        try opener.requireExisting(folder.url, directory: true)
    }

    @Test func theModelOpensThroughTheInjectedOpenerOnly() async throws {
        let opener = RecordingOpener()
        let rig = try JobsRig(["jobs.list": [.fixture(SettingsFixtures.allJobs)]])
        let model = JobSettingsModel(client: rig.client, opener: opener, sleep: { _ in })
        model.checkoutPath = { "/Users/mike/projects/Friday" }
        await model.refresh()
        let view = try #require(model.selectedJob)
        model.editPrompt(view)
        model.showFolder(view)
        #expect(opener.files.count == 1)
        #expect(opener.folders.count == 1)
    }
}
