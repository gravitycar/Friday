import Foundation
import Testing

@testable import FridayKit

@Suite struct TaskRowDisplayTests {
    private func display(
        refUrl: String? = "https://gitlab.com/metarouter/ion/-/merge_requests/1", notes: String = "Note."
    ) throws -> TaskRowDisplay {
        TaskRowDisplay(
            try RowBuilder.row(refUrl: refUrl, notes: notes), timeZone: TimeZone(identifier: "UTC")!,
            locale: Locale(identifier: "en_US_POSIX"))
    }

    @Test func fieldsAreCopiedAsSent() throws {
        let row = try RowBuilder.row(3, name: "Pipelines ion!9", ref: "metarouter/ion!9", notes: "Retried once.")
        let shown = TaskRowDisplay(row)
        #expect(shown.name == "Pipelines ion!9")
        #expect(shown.jobName == "Reviews")
        #expect(shown.refText == "metarouter/ion!9")
        #expect(shown.notesLine == "Retried once.")
    }

    @Test func httpsRefIsALink() throws {
        let shown = try display(refUrl: "https://gitlab.com/a/b")
        #expect(shown.refURL == URL(string: "https://gitlab.com/a/b"))
    }

    @Test func mixedCaseHttpsSchemeIsALink() throws {
        #expect(try display(refUrl: "HTTPS://gitlab.com/a").refURL != nil)
    }

    @Test(arguments: [
        nil, "", "http://gitlab.com/a", "javascript:alert(1)", "file:///etc/passwd", "gitlab.com/a", "ftp://x/y",
    ])
    func otherRefUrlsAreRefused(_ refUrl: String?) throws {
        let shown = try display(refUrl: refUrl)
        #expect(shown.refURL == nil)
        #expect(shown.refText == "metarouter/ion!1")
    }

    @Test func emptyNotesGiveNoLineAndNoTrailingComma() throws {
        let shown = try display(notes: "")
        #expect(shown.notesLine == nil)
        #expect(!shown.accessibilityLabel.hasSuffix(","))
        #expect(!shown.accessibilityLabel.hasSuffix(", "))
        #expect(!shown.visibleStrings.contains(""))
    }

    @Test func accessibilityLabelJoinsTheParts() throws {
        let shown = try display()
        #expect(
            shown.accessibilityLabel == "Item 0, Reviews, metarouter/ion!1, updated \(shown.updatedText), Note.")
    }

    @Test func timeFormatIsLocalAndAbbreviated() throws {
        let shown = try display()
        #expect(shown.updatedText.contains("Dec 13, 2026"))
        #expect(shown.updatedText.contains("3:04"))
    }

    @Test func timeFormatFollowsTheTimeZone() throws {
        let row = try RowBuilder.row()
        let shown = TaskRowDisplay(
            row, timeZone: TimeZone(identifier: "America/Los_Angeles")!, locale: Locale(identifier: "en_US_POSIX"))
        #expect(shown.updatedText.contains("7:04"))
    }

    @Test func displayHoldsNoTaskHandle() throws {
        let row = try RowBuilder.row(5)
        let shown = TaskRowDisplay(row)
        let labels = Mirror(reflecting: shown).children.compactMap(\.label)
        #expect(!labels.contains("handle"))
        for child in Mirror(reflecting: shown).children {
            #expect(!(child.value is TaskHandle))
        }
        let joined = shown.visibleStrings.joined(separator: "|") + shown.accessibilityLabel
        #expect(!joined.contains(row.handle.rawValue))
        #expect(!joined.contains("tk_"))
    }
}
