import Foundation
import Testing

@testable import FridayKit

@Suite struct CodingTests {
    private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
        try ContractCoding.decoder().decode(type, from: Data(json.utf8))
    }

    private func encoded<T: Encodable>(_ value: T) throws -> String {
        String(decoding: try ContractCoding.encoder().encode(value), as: UTF8.self)
    }

    @Test func timestampKeepsItsText() throws {
        let stamp = try decode(Timestamp.self, "\"2026-12-13T15:04:05.123Z\"")
        #expect(stamp.rawValue == "2026-12-13T15:04:05.123Z")
        #expect(abs(stamp.date.timeIntervalSince1970 - 1_797_174_245.123) < 0.0005)
        #expect(try encoded(stamp) == "\"2026-12-13T15:04:05.123Z\"")
    }

    @Test func timestampWithoutMillisecondsIsRejected() {
        #expect(throws: (any Error).self) { try decode(Timestamp.self, "\"2026-12-13T15:04:05Z\"") }
    }

    @Test func timestampWithOffsetIsRejected() {
        #expect(throws: (any Error).self) { try decode(Timestamp.self, "\"2026-12-13T15:04:05.123+01:00\"") }
    }

    @Test func timestampFromDateUsesTheEngineFormat() {
        let stamp = Timestamp(date: Date(timeIntervalSince1970: 1_797_174_245.123))
        #expect(stamp.rawValue == "2026-12-13T15:04:05.123Z")
    }

    @Test func badHandleIsRejected() {
        #expect(throws: (any Error).self) { try decode(TaskHandle.self, "\"tk_ABC\"") }
    }

    @Test func unknownEngineStateIsRejected() {
        let json = """
            {"api_version":1,"engine_version":"0.1.0","state":"sleeping","usage_paused_until":null,
             "controls":[],"needs_me_count":0,"running":{"mac":0,"bartleby":0}}
            """
        #expect(throws: (any Error).self) { try decode(EngineStatus.self, json) }
    }

    @Test func statusWithSpacesDecodes() throws {
        #expect(try decode(TaskStatus.self, "\"needs feedback\"") == .needsFeedback)
    }

    @Test func budgetChangeEncodes() throws {
        #expect(
            try encoded(JobFieldChange.budgetUsd(.reviews, 5))
                == "{\"field\":\"budget_usd\",\"job\":\"reviews\",\"value\":5}")
    }

    @Test func adHocModeChangeEncodes() throws {
        #expect(
            try encoded(JobFieldChange.mode(.adHoc, .live))
                == "{\"field\":\"mode\",\"job\":\"ad-hoc\",\"value\":\"live\"}")
    }

    @Test func disallowedJobFieldIsRejectedByName() {
        do {
            _ = try decode(JobFieldChange.self, "{\"job\":\"reviews\",\"field\":\"profile\",\"value\":\"x\"}")
            Issue.record("expected a throw")
        } catch {
            #expect("\(error)".contains("profile"))
        }
    }

    @Test func wrongValueTypeIsRejected() {
        #expect(throws: (any Error).self) {
            try decode(JobFieldChange.self, "{\"job\":\"reviews\",\"field\":\"budget_usd\",\"value\":\"5\"}")
        }
    }

    @Test func settingChangeEncodes() throws {
        #expect(try encoded(EngineSettingChange.runLimitMac(3)) == "{\"field\":\"run_limit_mac\",\"value\":3}")
    }

    @Test func bartlebyLimitFieldIsRejectedByName() {
        do {
            _ = try decode(EngineSettingChange.self, "{\"field\":\"run_limit_bartleby\",\"value\":1}")
            Issue.record("expected a throw")
        } catch {
            #expect("\(error)".contains("run_limit_bartleby"))
        }
    }

    @Test func settingsCarryAMacLimitOnly() throws {
        let fixture = try #require(try ContractFixtures.load().first { $0.file == "settings.get/defaults.json" })
        let settings = try ContractCoding.decoder().decode(
            EngineSettings.self, from: try #require(fixture.response["result"]).data())
        #expect(settings.runLimits.mac >= 1)
    }

    @Test func emptyHandledQueryEncodesAsEmptyObject() throws {
        #expect(try encoded(HandledQuery()) == "{}")
    }
}
