import Foundation
import Testing

@testable import FridayKit

@Suite struct TaskDetailDisplayTests {
    private let utc = TimeZone(identifier: "UTC")!
    private let posix = Locale(identifier: "en_US_POSIX")
    private let us = Locale(identifier: "en_US")

    private func display(_ detail: TaskDetail, locale: Locale? = nil) -> TaskDetailDisplay {
        TaskDetailDisplay(detail, timeZone: utc, locale: locale ?? posix)
    }

    @Test func parentShowsChildrenAndOutwardActionsInOrder() throws {
        let shown = display(try DetailFixtures.detail())
        #expect(shown.children.map(\.name) == ["Fix threads ion!4702, null check"])
        #expect(shown.children.map(\.status) == ["done-auto"])
        #expect(shown.parent == nil)
        #expect(shown.outwardActions.map(\.action) == ["reply_to_thread", "award_emoji"])
        #expect(shown.outwardActions.map(\.result) == ["Done", "Would do (dry run)"])
        #expect(shown.outwardActions[1].reason == "The job is in dry-run mode.")
        #expect(shown.outwardActions[0].target == "metarouter/ion!4702 thread 1")
        #expect(shown.status == "done-auto")
        #expect(shown.description == "Handle the open review threads on ion!4702.")
    }

    @Test func outwardActionDetailIsShown() throws {
        let detail = try DetailFixtures.detail { object in
            var actions = object["outward_actions"] as! [[String: Any]]
            actions[0]["detail"] = "Pushed 3 commits to the branch."
            object["outward_actions"] = actions
        }
        let shown = display(detail)
        #expect(shown.outwardActions[0].detail == "Pushed 3 commits to the branch.")
        #expect(shown.outwardActions[1].detail == nil)
        #expect(shown.visibleStrings.contains("Pushed 3 commits to the branch."))
    }

    @Test func listsKeepTheEnginesOrder() throws {
        let detail = try DetailFixtures.detail { object in
            let link = { (index: Int, name: String) -> [String: Any] in
                ["handle": RowBuilder.handle(index), "name": name, "status": "new"]
            }
            object["children"] = [link(1, "Zulu"), link(2, "Alpha"), link(3, "Mike")]
            var runs = object["runs"] as! [[String: Any]]
            runs[0]["outcome"] = "first"
            var second = runs[0]
            second["outcome"] = "second"
            second["host"] = "bartleby"
            object["runs"] = [runs[0], second]
        }
        let shown = display(detail)
        #expect(shown.children.map(\.name) == ["Zulu", "Alpha", "Mike"])
        #expect(shown.runs.map(\.outcome) == ["first", "second"])
    }

    @Test func bartlebyChildShowsHostVersionAndParent() throws {
        let shown = display(try DetailFixtures.detail(DetailFixtures.childFile))
        let run = try #require(shown.runs.first)
        #expect(run.host == "Bartleby")
        #expect(run.jobVersion == "3f9a1c7d")
        #expect(run.jobVersion?.contains(DetailText.uncommittedJob) == false)
        #expect(shown.parent?.name == "MR Comments ion!4702, review threads")
        #expect(shown.parent?.status == "done-auto")
        #expect(shown.children.isEmpty)
        #expect(shown.outwardActions.isEmpty)
    }

    @Test func costsAreFormattedAsDollars() throws {
        let detail = try DetailFixtures.detail(DetailFixtures.childFile) { object in
            object["cost_usd"] = 0.84
            var runs = object["runs"] as! [[String: Any]]
            runs[0]["cost_usd"] = 0.84
            object["runs"] = runs
        }
        let shown = display(detail, locale: us)
        #expect(shown.totalCost == "$0.84")
        #expect(shown.runs[0].cost == "$0.84")
    }

    @Test func unknownCostAndOpenRun() throws {
        let detail = try DetailFixtures.detail { object in
            var runs = object["runs"] as! [[String: Any]]
            runs[0]["cost_usd"] = NSNull()
            runs[0]["ended_at"] = NSNull()
            object["runs"] = runs
        }
        let run = try #require(display(detail).runs.first)
        #expect(run.cost == "Cost not recorded")
        #expect(run.ended == "Running")
    }

    @Test func dirtyJobFolderIsSaid() throws {
        let detail = try DetailFixtures.detail(DetailFixtures.childFile) { object in
            var runs = object["runs"] as! [[String: Any]]
            runs[0]["job_folder_dirty"] = true
            object["runs"] = runs
        }
        let run = try #require(display(detail).runs.first)
        #expect(run.jobVersion == "3f9a1c7d with uncommitted job changes")
    }

    @Test func noJobCommitMeansNoVersion() throws {
        let run = try #require(display(try DetailFixtures.detail()).runs.first)
        #expect(run.jobVersion == nil)
    }

    @Test func emptyTextsGetPlaceholders() throws {
        let detail = try DetailFixtures.detail { object in
            object["description"] = ""
            object["notes"] = ""
            object["runs"] = [[String: Any]]()
            object["outward_actions"] = [[String: Any]]()
        }
        let shown = display(detail)
        #expect(shown.description == "No description.")
        #expect(shown.notes == "No notes yet.")
        #expect(shown.runs.isEmpty)
        #expect(shown.outwardActions.isEmpty)
    }

    @Test func notesAreShownInFull() throws {
        let notes = (1...80).map { "Line \($0) of the notes, with some text." }.joined(separator: "\n")
        let detail = try DetailFixtures.detail { $0["notes"] = notes }
        #expect(display(detail).notes == notes)
    }

    @Test func untrustedTextStaysLiteral() throws {
        let hostile =
            "[click here](https://evil.example/x) <a href=\"https://evil.example\">go</a> <b>bold</b> javascript:alert(1) **star** `code`"
        let detail = try DetailFixtures.detail { object in
            object["notes"] = hostile
            object["description"] = hostile
            var actions = object["outward_actions"] as! [[String: Any]]
            actions[0]["detail"] = hostile
            actions[0]["reason"] = hostile
            object["outward_actions"] = actions
        }
        let shown = display(detail)
        #expect(shown.notes == hostile)
        #expect(shown.description == hostile)
        #expect(shown.outwardActions[0].detail == hostile)
        #expect(shown.outwardActions[0].reason == hostile)
        #expect(shown.visibleStrings.contains(hostile))
    }

    @Test func headerRowKeepsTheEnginesActionsAndRowLinkRule() throws {
        let shown = display(try DetailFixtures.detail())
        #expect(shown.task.actions == [.open, .resume])
        #expect(shown.row.refURL?.absoluteString == "https://gitlab.com/metarouter/ion/-/merge_requests/4702")
        let plain = try DetailFixtures.detail { object in
            var task = object["task"] as! [String: Any]
            task["ref_url"] = "http://example.com/x"
            object["task"] = task
        }
        #expect(display(plain).row.refURL == nil)
    }
}
