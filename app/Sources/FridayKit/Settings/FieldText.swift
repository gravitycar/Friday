import Foundation

public struct FieldInputError: Error, Equatable, Sendable {
    public let message: String
}

public enum FieldText {
    static let budgetStyle: FloatingPointFormatStyle<Double> =
        .number
        .locale(Locale(identifier: "en_US_POSIX"))
        .grouping(.never)
        .precision(.fractionLength(0...2))

    public static func value(_ fields: JobFields?, _ field: JobField) -> String {
        guard let fields else { return "" }
        switch field {
        case .schedule: return fields.schedule ?? ""
        case .timezone: return fields.timezone ?? ""
        case .model: return fields.model
        case .budgetUsd: return fields.budgetUsd.formatted(budgetStyle)
        case .enabled, .mode: return ""
        }
    }

    public static func jobChange(_ key: JobFieldKey, text: String) throws(FieldInputError) -> JobFieldChange {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        switch key.field {
        case .enabled, .mode:
            throw FieldInputError(message: "\(key.field.rawValue) is not a text field")
        case .schedule, .timezone, .model, .budgetUsd:
            break
        }
        guard !trimmed.isEmpty else { throw FieldInputError(message: SettingsText.enterValue) }
        switch key.field {
        case .schedule: return .schedule(key.job, trimmed)
        case .timezone: return .timezone(key.job, trimmed)
        case .model: return .model(key.job, trimmed)
        case .budgetUsd:
            let digits = trimmed.hasPrefix("$") ? String(trimmed.dropFirst()) : trimmed
            guard let amount = Double(digits), amount.isFinite else {
                throw FieldInputError(message: SettingsText.enterDollars)
            }
            return .budgetUsd(key.job, amount)
        case .enabled, .mode:
            throw FieldInputError(message: "\(key.field.rawValue) is not a text field")
        }
    }

    public static func value(_ settings: EngineSettings, _ field: EngineSettingField) -> String {
        switch field {
        case .runLimitMac: return String(settings.runLimits.mac)
        case .checkoutPath: return settings.checkoutPath
        }
    }

    public static func engineChange(
        _ field: EngineSettingField, text: String
    ) throws(FieldInputError) -> EngineSettingChange {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        switch field {
        case .runLimitMac:
            guard let limit = Int(trimmed) else { throw FieldInputError(message: SettingsText.enterWholeNumber) }
            return .runLimitMac(limit)
        case .checkoutPath:
            guard !trimmed.isEmpty else { throw FieldInputError(message: SettingsText.enterValue) }
            return .checkoutPath(trimmed)
        }
    }
}
