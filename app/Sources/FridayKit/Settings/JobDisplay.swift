import Foundation

public enum JobDisplay {
    public static func label(_ field: JobField) -> String {
        switch field {
        case .enabled: return "Enabled"
        case .mode: return "Mode"
        case .schedule: return "Schedule"
        case .timezone: return "Time zone"
        case .model: return "Model"
        case .budgetUsd: return "Budget per run (USD)"
        }
    }

    public static func modeLabel(_ mode: JobMode) -> String {
        switch mode {
        case .dryRun: return "Dry run"
        case .live: return "Live"
        }
    }

    public static func problemLines(_ problem: JobProblem) -> [String] {
        let first: String
        if let line = problem.line {
            first = "\(problem.file), line \(line): \(problem.message)"
        } else if let field = problem.field {
            first = "\(problem.file), \(field): \(problem.message)"
        } else {
            first = "\(problem.file): \(problem.message)"
        }
        return [first, problem.usingLastGood ? SettingsText.usingLastGood : SettingsText.notRunning]
    }

    public static func runStyle(timeZone: TimeZone, locale: Locale) -> Date.FormatStyle {
        Date.FormatStyle(locale: locale, timeZone: timeZone)
            .weekday(.abbreviated).month(.abbreviated).day().hour().minute()
    }

    public static func runLines(
        _ runs: [Timestamp], timeZone: TimeZone = .current, locale: Locale = .current
    ) -> [String] {
        let style = runStyle(timeZone: timeZone, locale: locale)
        return runs.map { $0.date.formatted(style) }
    }
}
