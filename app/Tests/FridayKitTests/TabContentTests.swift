import Foundation
import Testing

@testable import FridayKit

@Suite struct TabContentTests {
    @Test(arguments: MainTab.allCases)
    func loadingShowsProgress(_ tab: MainTab) {
        #expect(TabContent.make(.loading, tab: tab) == .progress)
    }

    @Test(arguments: MainTab.allCases)
    func unreachableShowsEngineNotRunning(_ tab: MainTab) {
        #expect(TabContent.make(.unreachable, tab: tab) == .engineNotRunning)
    }

    @Test(arguments: MainTab.allCases)
    func failureKeepsTheMessage(_ tab: MainTab) {
        #expect(TabContent.make(.failed("Boom."), tab: tab) == .failure(message: "Boom."))
    }

    @Test func emptyMessagesAreTheSpecOnes() {
        #expect(TabContent.make(.loaded([]), tab: .needsMe) == .empty(message: "Nothing needs you right now."))
        #expect(
            TabContent.make(.loaded([]), tab: .handled)
                == .empty(message: "Friday has not finished any task in this period."))
    }

    @Test func rowsKeepTheOrderGiven() throws {
        let rows = try [3, 1, 2].map { try RowBuilder.row($0) }
        #expect(TabContent.make(.loaded(rows), tab: .needsMe) == .rows(rows))
    }

    @Test func fixedStrings() {
        #expect(MainWindowText.engineNotRunning == "Friday's engine is not running")
        #expect(MainTab.needsMe.title == "Friday Needs Me")
        #expect(MainTab.handled.title == "Friday Handled It")
        #expect(MainWindowText.startEngine == "Start Engine")
        #expect(MainWindowText.retry == "Retry")
    }

    @Test func fourStatesAreDistinct() throws {
        let contents: [TabContent] = [
            TabContent.make(.loading, tab: .needsMe),
            TabContent.make(.unreachable, tab: .needsMe),
            TabContent.make(.failed("x"), tab: .needsMe),
            TabContent.make(.loaded([]), tab: .needsMe),
            TabContent.make(.loaded(try RowBuilder.rows(1)), tab: .needsMe),
        ]
        for (index, content) in contents.enumerated() {
            for other in contents.indices where other != index {
                #expect(content != contents[other])
            }
            if case .rows = content { #expect(index == 4) }
        }
    }

    @Test func mapPassesStatesThroughAndTransformsLoaded() {
        #expect(Loadable<Int>.loading.map { $0 + 1 } == .loading)
        #expect(Loadable<Int>.unreachable.map { $0 + 1 } == .unreachable)
        #expect(Loadable<Int>.failed("no").map { $0 + 1 } == .failed("no"))
        #expect(Loadable<Int>.loaded(1).map { $0 + 1 } == .loaded(2))
        #expect(Loadable<Int>.loaded(1).map { String($0) } == .loaded("1"))
    }
}
