import Foundation

public struct TaskRowDisplay: Equatable, Sendable {
    public let name: String
    public let jobName: String
    public let refText: String
    public let refURL: URL?
    public let updatedText: String
    public let notesLine: String?

    public init(_ row: TaskRow, timeZone: TimeZone = .current, locale: Locale = .current) {
        name = row.name
        jobName = row.jobName
        refText = row.ref
        refURL = row.refUrl.flatMap { URL(string: $0) }.flatMap { $0.scheme?.lowercased() == "https" ? $0 : nil }
        updatedText = row.updatedAt.date.formatted(
            Date.FormatStyle(date: .abbreviated, time: .shortened, locale: locale, timeZone: timeZone))
        notesLine = row.notesFirstLine.isEmpty ? nil : row.notesFirstLine
    }

    public var accessibilityLabel: String {
        var parts = [name, jobName, refText, "updated \(updatedText)"]
        if let notesLine { parts.append(notesLine) }
        return parts.joined(separator: ", ")
    }

    public var visibleStrings: [String] {
        [name, jobName, refText, updatedText, notesLine ?? ""].filter { !$0.isEmpty }
    }
}
