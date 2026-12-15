import Foundation
import Testing

@testable import FridayKit

@Suite struct OpenTargetTests {
    @Test func httpsOpensInTheBrowser() throws {
        let target = OpenTarget("https://gitlab.com/metarouter/ion/-/merge_requests/1")
        #expect(target == .web(try #require(URL(string: "https://gitlab.com/metarouter/ion/-/merge_requests/1"))))
    }

    @Test func absoluteFileIsRevealed() throws {
        let text = "file:///Users/mike/projects/Friday/jobs/reviews/job.md"
        #expect(OpenTarget(text) == .file(try #require(URL(string: text))))
    }

    @Test(arguments: [
        "http://example.com/x", "javascript:alert(1)", "file:relative/job.md", "ftp://example.com/x",
        "https://", "https:///nohost", "mailto:a@b.c", "x-man-page://ls", "not a url", "",
    ])
    func otherSchemesAreRefused(text: String) {
        #expect(OpenTarget(text) == nil)
    }

    @Test func nilIsRefused() {
        #expect(OpenTarget(nil) == nil)
    }

    @Test func schemeCaseDoesNotMatter() {
        #expect(OpenTarget("HTTPS://gitlab.com/x") != nil)
        #expect(OpenTarget("JAVASCRIPT:alert(1)") == nil)
    }
}
