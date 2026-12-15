import Foundation
import Testing

@testable import FridayKit

@Suite struct StatusBarContentTests {
    private let utc = TimeZone(identifier: "UTC")!
    private let posix = Locale(identifier: "en_US_POSIX")

    private func date(_ raw: String) throws -> Date { try Timestamp(raw).date }

    @Test func runningShowsPauseAndStop() throws {
        let content = StatusBarContent.make(.loaded(try StatusFixtures.fixtureStatus("running")))
        #expect(content.indicator == .running)
        #expect(content.text == StatusText.running)
        #expect(content.buttons == [.control(.pause), .control(.stop)])
    }

    @Test func stoppedShowsResume() throws {
        let content = StatusBarContent.make(.loaded(try StatusFixtures.fixtureStatus("stopped")))
        #expect(content.indicator == .stopped)
        #expect(content.text == StatusText.stopped)
        #expect(content.buttons == [.control(.resume)])
    }

    @Test func pausedKeepsTheEnginesButtonOrder() throws {
        let status = try StatusFixtures.status(state: "paused", controls: ["resume", "stop"])
        let content = StatusBarContent.make(.loaded(status))
        #expect(content.indicator == .paused)
        #expect(content.text == StatusText.paused)
        #expect(content.buttons == [.control(.resume), .control(.stop)])
    }

    @Test func buttonOrderFollowsTheEngineNotTheApp() throws {
        let status = try StatusFixtures.status(state: "running", controls: ["stop", "pause"])
        #expect(StatusBarContent.make(.loaded(status)).buttons == [.control(.stop), .control(.pause)])
    }

    @Test func aStatusWithNoControlsShowsNoButtons() throws {
        let status = try StatusFixtures.status(state: "running", controls: [])
        #expect(StatusBarContent.make(.loaded(status)).buttons.isEmpty)
    }

    @Test func usagePauseTodayShowsOnlyTheTime() throws {
        let status = try StatusFixtures.fixtureStatus("paused-usage")
        let content = StatusBarContent.make(
            .loaded(status), now: try date("2026-12-14T10:00:00.000Z"), timeZone: utc, locale: posix)
        #expect(content.indicator == .pausedUsage)
        #expect(content.text.hasPrefix("Paused for usage until "))
        #expect(content.text.contains("7:00"))
        #expect(!content.text.contains("2026"))
        #expect(content.buttons == [.control(.pause), .control(.stop)])
    }

    @Test func usagePauseOnALaterDayShowsTheDate() throws {
        let status = try StatusFixtures.fixtureStatus("paused-usage")
        let content = StatusBarContent.make(
            .loaded(status), now: try date("2026-12-12T10:00:00.000Z"), timeZone: utc, locale: posix)
        #expect(content.text.hasPrefix("Paused for usage until "))
        #expect(content.text.contains("Dec 14"))
        #expect(content.text.contains("7:00"))
    }

    @Test func theSameDayIsJudgedInTheGivenTimeZone() throws {
        let status = try StatusFixtures.status(
            state: "paused_usage", controls: ["pause", "stop"], until: "2026-12-15T03:00:00.000Z")
        let la = TimeZone(identifier: "America/Los_Angeles")!
        let sameLocalDay = StatusBarContent.make(
            .loaded(status), now: try date("2026-12-14T16:00:00.000Z"), timeZone: la, locale: posix)
        #expect(sameLocalDay.text.contains("7:00"))
        #expect(!sameLocalDay.text.contains("Dec"))
        let nextUtcDay = StatusBarContent.make(
            .loaded(status), now: try date("2026-12-15T01:00:00.000Z"), timeZone: utc, locale: posix)
        #expect(!nextUtcDay.text.contains("Dec"))
        let differentDay = StatusBarContent.make(
            .loaded(status), now: try date("2026-12-13T16:00:00.000Z"), timeZone: la, locale: posix)
        #expect(differentDay.text.contains("Dec 14"))
    }

    @Test func usagePauseWithoutATimeSaysSo() throws {
        let status = try StatusFixtures.status(state: "paused_usage", controls: ["pause", "stop"])
        let content = StatusBarContent.make(.loaded(status))
        #expect(content.indicator == .pausedUsage)
        #expect(content.text == StatusText.pausedUsageNoTime)
    }

    @Test func notReachableOffersStartEngine() {
        let content = StatusBarContent.make(.unreachable)
        #expect(content.indicator == .unreachable)
        #expect(content.text == "Friday's engine is not running")
        #expect(content.buttons == [.startEngine])
    }

    @Test func connectingHasNoButtons() {
        let content = StatusBarContent.make(.loading)
        #expect(content.indicator == .connecting)
        #expect(content.text == StatusText.connecting)
        #expect(content.buttons.isEmpty)
    }

    @Test func failureOffersRetry() {
        let content = StatusBarContent.make(.failed("x"))
        #expect(content.indicator == .failed)
        #expect(content.text == "x")
        #expect(content.buttons == [.retry])
    }

    @Test func labelsAreFixed() {
        #expect(StatusBarContent.label(.control(.pause)) == "Pause")
        #expect(StatusBarContent.label(.control(.resume)) == "Resume")
        #expect(StatusBarContent.label(.control(.stop)) == "Stop")
        #expect(StatusBarContent.label(.startEngine) == "Start Engine")
        #expect(StatusBarContent.label(.retry) == "Retry")
    }

    @Test func noBarTextShowsATaskHandle() throws {
        let strings = [
            StatusText.running, StatusText.paused, StatusText.stopped, StatusText.pausedUsagePrefix,
            StatusText.pausedUsageNoTime, StatusText.connecting, StatusText.pause, StatusText.resume,
            StatusText.stop, StatusText.retry, StatusText.stopTitle, StatusText.stopMessage,
            StatusText.stopConfirm, StatusText.cancel, StatusText.controlUnreachable, StatusText.notInstalled,
        ]
        for text in strings { #expect(!text.contains("tk_")) }
        for name in ["running", "stopped", "paused-usage"] {
            let content = StatusBarContent.make(.loaded(try StatusFixtures.fixtureStatus(name)))
            #expect(!content.text.contains("tk_"))
        }
    }
}
