import Foundation
import Testing

@testable import FridayKit

@Suite struct FieldTextTests {
    private func fields(
        schedule: String? = "0 8 * * *", budget: Double = 5, timezone: String? = "America/Denver"
    ) throws -> JobFields {
        let object: [String: Any] = [
            "enabled": true, "mode": "dry-run", "schedule": schedule as Any? ?? NSNull(),
            "timezone": timezone as Any? ?? NSNull(), "model": "sonnet", "budget_usd": budget,
        ]
        return try ContractCoding.decoder().decode(
            JobFields.self, from: JSONSerialization.data(withJSONObject: object))
    }

    @Test(arguments: [(5.0, "5"), (2.5, "2.5"), (1.5, "1.5"), (1000.0, "1000"), (0.25, "0.25")])
    func budgetIsShownPlainly(budget: Double, shown: String) throws {
        #expect(FieldText.value(try fields(budget: budget), .budgetUsd) == shown)
    }

    @Test func nullSettingsShowNothing() {
        for field in JobField.allCases { #expect(FieldText.value(nil, field) == "") }
    }

    @Test func aJobWithoutAScheduleShowsNothingForIt() throws {
        let adHoc = try fields(schedule: nil, timezone: nil)
        #expect(FieldText.value(adHoc, .schedule) == "")
        #expect(FieldText.value(adHoc, .timezone) == "")
    }

    @Test func textFieldsShowTheEngineValueAndPickersShowNothing() throws {
        let value = try fields()
        #expect(FieldText.value(value, .schedule) == "0 8 * * *")
        #expect(FieldText.value(value, .timezone) == "America/Denver")
        #expect(FieldText.value(value, .model) == "sonnet")
        #expect(FieldText.value(value, .enabled) == "")
        #expect(FieldText.value(value, .mode) == "")
    }

    @Test func scheduleTextIsTrimmed() throws {
        let change = try FieldText.jobChange(JobFieldKey(job: .reviews, field: .schedule), text: " 0 8 1-5 ")
        #expect(change == .schedule(.reviews, "0 8 1-5"))
    }

    @Test func timezoneAndModelBecomeTheirOwnChanges() throws {
        #expect(
            try FieldText.jobChange(JobFieldKey(job: .rebases, field: .timezone), text: "Europe/Paris")
                == .timezone(.rebases, "Europe/Paris"))
        #expect(
            try FieldText.jobChange(JobFieldKey(job: .rebases, field: .model), text: "opus") == .model(.rebases, "opus")
        )
    }

    @Test(arguments: [("$5", 5.0), ("5", 5.0), (" 2.5 ", 2.5), ("0", 0.0), ("-1", -1.0)])
    func budgetTextBecomesANumberAndTheEngineJudgesIt(text: String, amount: Double) throws {
        let change = try FieldText.jobChange(JobFieldKey(job: .reviews, field: .budgetUsd), text: text)
        #expect(change == .budgetUsd(.reviews, amount))
    }

    @Test(arguments: ["five", "$", "$$5", "1,5", "nan", "inf", "5 dollars"])
    func aBudgetThatIsNotANumberIsRefusedLocally(text: String) {
        #expect(throws: FieldInputError(message: SettingsText.enterDollars)) {
            try FieldText.jobChange(JobFieldKey(job: .reviews, field: .budgetUsd), text: text)
        }
    }

    @Test(arguments: [JobField.schedule, .timezone, .model, .budgetUsd])
    func emptyTextIsRefused(field: JobField) {
        #expect(throws: FieldInputError(message: SettingsText.enterValue)) {
            try FieldText.jobChange(JobFieldKey(job: .reviews, field: field), text: " \n")
        }
    }

    @Test(arguments: [JobField.enabled, .mode])
    func pickerFieldsAreNotTextFields(field: JobField) {
        #expect(throws: FieldInputError(message: "\(field.rawValue) is not a text field")) {
            try FieldText.jobChange(JobFieldKey(job: .reviews, field: field), text: "x")
        }
    }

    @Test func macLimitIsAWholeNumber() throws {
        #expect(try FieldText.engineChange(.runLimitMac, text: "3") == .runLimitMac(3))
        #expect(try FieldText.engineChange(.runLimitMac, text: " 16 ") == .runLimitMac(16))
        #expect(try FieldText.engineChange(.runLimitMac, text: "0") == .runLimitMac(0))
        for text in ["2.5", "two", "", "1e1"] {
            #expect(throws: FieldInputError(message: SettingsText.enterWholeNumber)) {
                try FieldText.engineChange(.runLimitMac, text: text)
            }
        }
    }

    @Test func checkoutPathIsSentAsTyped() throws {
        #expect(
            try FieldText.engineChange(.checkoutPath, text: "~/projects/Friday") == .checkoutPath("~/projects/Friday"))
        #expect(throws: FieldInputError(message: SettingsText.enterValue)) {
            try FieldText.engineChange(.checkoutPath, text: "  ")
        }
    }

    @Test func engineValuesComeFromTheSettings() throws {
        let result = try FixtureRouter.fixtureResult("settings.get/defaults.json")
        let settings = try ContractCoding.decoder().decode(EngineSettings.self, from: result.data())
        #expect(FieldText.value(settings, .runLimitMac) == "2")
        #expect(FieldText.value(settings, .checkoutPath) == "/Users/mike/projects/Friday")
    }
}
