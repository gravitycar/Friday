import Foundation
import Testing

@testable import FridayKit

final class RecordingOpener: JobFolderOpening, @unchecked Sendable {
    private(set) var files: [URL] = []
    private(set) var folders: [URL] = []
    var failure: OpenFailure?

    @MainActor func openInEditor(_ file: URL) throws(OpenFailure) {
        if let failure { throw failure }
        files.append(file)
    }

    @MainActor func showInFinder(_ folder: URL) throws(OpenFailure) {
        if let failure { throw failure }
        folders.append(folder)
    }
}

enum SettingsFixtures {
    static let allJobs = "jobs.list/all-jobs.json"
    static let noGoodVersion = "jobs.list/no-good-version.json"
    static let defaults = "settings.get/defaults.json"

    static func job(_ key: String, in label: String = allJobs) throws -> JSONValue {
        guard case .array(let jobs) = try #require(try FixtureRouter.fixtureResult(label)["jobs"]) else {
            throw FixtureError.badShape(label)
        }
        return try #require(jobs.first { $0["key"]?.stringValue == key })
    }

    static func runs(_ values: [String]) -> JSONValue {
        .object(["next_runs": .array(values.map { .string($0) })])
    }

    static func timestamps(_ values: [String]) throws -> [Timestamp] {
        try values.map { try Timestamp($0) }
    }

    static func settings(mac: Int) throws -> JSONValue {
        try FixtureRouter.fixtureResult(defaults).replacing(["run_limits", "mac"], with: .number(Double(mac)))
    }
}

@MainActor
struct JobsRig {
    let router: FixtureRouter
    let server: FakeEngineServer
    let client: EngineClient
    let opener = RecordingOpener()
    let model: JobSettingsModel

    init(_ table: [String: [FixtureReply]], sleep: @escaping RefreshLoop.Sleeper = { _ in }) throws {
        router = FixtureRouter(table)
        server = try FakeEngineServer(reply: router.handler)
        client = fixtureClient(server)
        model = JobSettingsModel(client: client, opener: opener, sleep: sleep)
        model.checkoutPath = { "/Users/mike/projects/Friday" }
    }
}

@MainActor
func settleUntilLoaded(_ model: JobSettingsModel) async {
    await settle {
        if case .loaded = model.jobs { return true }
        return false
    }
}

@MainActor
func draftState(_ model: JobSettingsModel, _ key: JobFieldKey) -> DraftState? {
    model.drafts[key]?.state
}
