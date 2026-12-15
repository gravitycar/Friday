import Foundation
import Testing

@testable import FridayKit

@Suite struct NamesOnlyTests {
    private static let folders = [
        "tasks.needsMe", "tasks.handled", "tasks.get", "tasks.done", "tasks.dismiss", "tasks.approve",
    ]

    @Test func noRowTextHoldsAHandle() throws {
        var checked = 0
        for folder in Self.folders {
            for row in try fixtureRows(folder: folder) {
                let shown = TaskRowDisplay(row)
                for text in shown.visibleStrings + [shown.accessibilityLabel] {
                    #expect(!text.contains(row.handle.rawValue), "\(folder): \(text)")
                    #expect(!text.contains("tk_"), "\(folder): \(text)")
                }
                checked += 1
            }
        }
        #expect(checked >= 8)
    }

    @Test func everyFixtureFolderYieldsRows() throws {
        for folder in Self.folders {
            #expect(!(try fixtureRows(folder: folder)).isEmpty, "\(folder) gave no rows")
        }
    }

    @Test func rowTypesCarryNoNumericIdField() throws {
        let rows = try fixtureRows(folder: "tasks.needsMe")
        let row = try #require(rows.first)
        let fixture = try #require(try ContractFixtures.load().first { $0.folder == "tasks.get" && $0.isSuccess })
        let result = try #require(fixture.response["result"])
        let detail = try ContractCoding.decoder().decode(TaskDetail.self, from: result.data())
        let link = try #require(detail.parent ?? detail.children.first)
        let banned: Set<String> = ["id", "taskId", "parentId"]
        for subject in [row as Any, link as Any, detail as Any] {
            let labels = Set(Mirror(reflecting: subject).children.compactMap(\.label))
            #expect(labels.isDisjoint(with: banned), "\(type(of: subject)) has \(labels.intersection(banned))")
        }
    }

    @Test func fixedStringsHoldNoNumber() {
        let strings: [(String, String)] = [
            ("needsMeTitle", MainWindowText.needsMeTitle), ("handledTitle", MainWindowText.handledTitle),
            ("engineNotRunning", MainWindowText.engineNotRunning), ("startEngine", MainWindowText.startEngine),
            ("loadFailedHeading", MainWindowText.loadFailedHeading), ("retry", MainWindowText.retry),
            ("needsMeEmpty", MainWindowText.needsMeEmpty), ("handledEmpty", MainWindowText.handledEmpty),
            ("customRange", MainWindowText.customRange), ("searchPrompt", MainWindowText.searchPrompt),
            ("fromLabel", MainWindowText.fromLabel), ("toLabel", MainWindowText.toLabel),
            ("noSelection", MainWindowText.noSelection),
            ("needsMe.title", MainTab.needsMe.title), ("handled.title", MainTab.handled.title),
            ("needsMe.empty", MainTab.needsMe.emptyMessage), ("handled.empty", MainTab.handled.emptyMessage),
        ]
        for (name, text) in strings {
            #expect(!text.contains { $0.isNumber }, "\(name) holds a digit")
        }
        #expect(MainWindowText.recentRange == "Last 7 days")
    }

    @Test func detailTextHoldsNoHandle() throws {
        var checked = 0
        for file in ["tasks.get/parent-with-children.json", "tasks.get/bartleby-child.json"] {
            let shown = TaskDetailDisplay(try DetailFixtures.detail(file))
            for text in shown.visibleStrings {
                #expect(!text.contains("tk_"), "\(file): \(text)")
                #expect(!text.contains(shown.task.handle.rawValue), "\(file): \(text)")
            }
            checked += shown.visibleStrings.count
        }
        #expect(checked > 10)
    }

    @Test func detailFixedStringsHoldNoNumber() {
        var strings: [(String, String)] = [
            ("selectPrompt", DetailText.selectPrompt), ("loadFailedHeading", DetailText.loadFailedHeading),
            ("description", DetailText.description), ("notes", DetailText.notes),
            ("children", DetailText.children), ("parent", DetailText.parent), ("runs", DetailText.runs),
            ("outwardActions", DetailText.outwardActions), ("totalCost", DetailText.totalCost),
            ("noDescription", DetailText.noDescription), ("noNotes", DetailText.noNotes),
            ("noRuns", DetailText.noRuns), ("noActions", DetailText.noActions),
            ("runRunning", DetailText.runRunning), ("costUnknown", DetailText.costUnknown),
            ("uncommittedJob", DetailText.uncommittedJob),
            ("engineNotRunningAction", DetailText.engineNotRunningAction),
            ("linkNotOpenable", DetailText.linkNotOpenable),
        ]
        for action in ItemAction.allCases { strings.append(("label \(action)", DetailText.label(action))) }
        for result in ActionResult.allCases { strings.append(("result \(result)", DetailText.result(result))) }
        for host in Host.allCases { strings.append(("host \(host)", DetailText.host(host))) }
        for (name, text) in strings {
            #expect(!text.contains { $0.isNumber }, "\(name) holds a digit")
        }
    }

    @Test @MainActor func engineErrorTextHoldsNoHandle() async throws {
        let fixtures = try ContractFixtures.load().filter {
            !$0.isSuccess && ["tasks.done", "tasks.approve", "tasks.resumeCommand", "tasks.get"].contains($0.folder)
        }
        #expect(fixtures.count >= 4)
        let server = try FakeEngineServer(reply: FakeEngineServer.fixtureReplay(fixtures))
        let client = fixtureClient(server)
        let actions = ItemActions(client: client, refresh: RefreshLoop())
        for fixture in fixtures {
            let handle = try TaskHandle(try #require(fixture.params?["task"]?.stringValue))
            switch fixture.folder {
            case "tasks.get":
                let feed = TaskDetailFeed(client: client)
                await feed.show(handle)
                guard case .failure(let message) = DetailContent.make(handle: feed.handle, state: feed.state) else {
                    Issue.record("\(fixture.file) did not fail")
                    continue
                }
                #expect(!message.contains("tk_"), "\(fixture.file): \(message)")
            default:
                let action: ItemAction =
                    fixture.folder == "tasks.done" ? .done : fixture.folder == "tasks.approve" ? .approve : .resume
                let row = try DetailFixtures.row(0, actions: [action.rawValue])
                var object = try #require(
                    try JSONSerialization.jsonObject(with: ContractCoding.encoder().encode(row)) as? [String: Any])
                object["handle"] = handle.rawValue
                let target = try ContractCoding.decoder().decode(
                    TaskRow.self, from: JSONSerialization.data(withJSONObject: object))
                await actions.perform(action, on: target)
                let message = try #require(actions.error(for: handle), Comment(rawValue: fixture.file))
                #expect(!message.contains("tk_"), "\(fixture.file): \(message)")
            }
        }
    }

    @Test func resumeCommandIsNeverRendered() throws {
        _ = try RepoPaths.requireRepoRoot()
        let folder = RepoPaths.sourcesURL.appendingPathComponent("Friday")
        let files = try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
            .filter { $0.pathExtension == "swift" }
        #expect(files.count > 5)
        let rendered = try Regex(#"(Text|Label)\([^\n]*\.command"#)
        for file in files {
            let text = try String(contentsOf: file, encoding: .utf8)
            #expect(text.firstMatch(of: rendered) == nil, "\(file.lastPathComponent) renders a command")
        }
    }
}
