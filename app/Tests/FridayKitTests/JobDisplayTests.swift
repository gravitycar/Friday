import Foundation
import Testing

@testable import FridayKit

@Suite struct JobDisplayTests {
    private func problem(file: String = "jobs/pipelines/job.md", field: String?, line: Int?, lastGood: Bool)
        throws -> JobProblem
    {
        let object: [String: Any] = [
            "file": file, "field": field as Any? ?? NSNull(), "line": line as Any? ?? NSNull(),
            "message": "The schedule has 6 fields; use 5.", "using_last_good": lastGood,
        ]
        return try ContractCoding.decoder().decode(
            JobProblem.self, from: JSONSerialization.data(withJSONObject: object))
    }

    @Test func aProblemWithALineNamesTheLine() throws {
        let lines = JobDisplay.problemLines(try problem(field: "schedule", line: 4, lastGood: true))
        #expect(lines[0] == "jobs/pipelines/job.md, line 4: The schedule has 6 fields; use 5.")
    }

    @Test func aProblemWithOnlyAFieldNamesTheField() throws {
        let lines = JobDisplay.problemLines(try problem(field: "schedule", line: nil, lastGood: true))
        #expect(lines[0] == "jobs/pipelines/job.md, schedule: The schedule has 6 fields; use 5.")
    }

    @Test func aProblemWithNeitherNamesOnlyTheFile() throws {
        let lines = JobDisplay.problemLines(try problem(field: nil, line: nil, lastGood: true))
        #expect(lines[0] == "jobs/pipelines/job.md: The schedule has 6 fields; use 5.")
    }

    @Test func theLineAfterSaysWhetherTheLastGoodVersionKeepsRunning() throws {
        let kept = JobDisplay.problemLines(try problem(field: nil, line: 1, lastGood: true))
        let stopped = JobDisplay.problemLines(try problem(field: nil, line: 1, lastGood: false))
        #expect(kept.count == 2 && stopped.count == 2)
        #expect(kept[1] == SettingsText.usingLastGood)
        #expect(stopped[1] == SettingsText.notRunning)
    }

    @Test func nextRunsAreShownInLocalTime() throws {
        let zone = try #require(TimeZone(identifier: "America/Los_Angeles"))
        let locale = Locale(identifier: "en_US")
        let run = try Timestamp("2026-12-14T15:30:00.000Z")
        let lines = JobDisplay.runLines([run], timeZone: zone, locale: locale)
        #expect(lines == [run.date.formatted(JobDisplay.runStyle(timeZone: zone, locale: locale))])
        #expect(lines[0].contains("Dec 14"))
        #expect(lines[0].contains("7:30"))
    }

    @Test func theSameInstantReadsDifferentlyInAnotherZone() throws {
        let locale = Locale(identifier: "en_US")
        let run = try Timestamp("2026-12-14T15:30:00.000Z")
        let denver = JobDisplay.runLines(
            [run], timeZone: try #require(TimeZone(identifier: "America/Denver")), locale: locale)
        #expect(denver[0].contains("8:30"))
    }

    @Test func nextRunsKeepTheOrderGiven() throws {
        let runs = try ["2026-12-15T15:30:00.000Z", "2026-12-14T15:30:00.000Z", "2026-12-16T15:30:00.000Z"].map {
            try Timestamp($0)
        }
        let zone = try #require(TimeZone(identifier: "America/Los_Angeles"))
        let lines = JobDisplay.runLines(runs, timeZone: zone, locale: Locale(identifier: "en_US"))
        #expect(lines.count == 3)
        #expect(lines[0].contains("Dec 15") && lines[1].contains("Dec 14") && lines[2].contains("Dec 16"))
    }

    @Test func noRunsGivesNoLines() {
        #expect(JobDisplay.runLines([]).isEmpty)
    }

    @Test func modeLabels() {
        #expect(JobDisplay.modeLabel(.dryRun) == "Dry run")
        #expect(JobDisplay.modeLabel(.live) == "Live")
    }

    @Test func everyFieldHasItsLabel() {
        let labels = JobField.allCases.map { JobDisplay.label($0) }
        #expect(
            labels == ["Enabled", "Mode", "Schedule", "Time zone", "Model", "Budget per run (USD)"])
    }
}
