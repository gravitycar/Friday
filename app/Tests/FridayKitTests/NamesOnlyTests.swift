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
}
