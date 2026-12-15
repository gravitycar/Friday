import Foundation

public struct Timestamp: Codable, Sendable, Hashable, Comparable {
    public let rawValue: String
    public let date: Date

    private static let style = Date.ISO8601FormatStyle(includingFractionalSeconds: true)

    public init(_ rawValue: String) throws {
        guard rawValue.wholeMatch(of: /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/) != nil else {
            throw TimestampError(value: rawValue)
        }
        do {
            self.date = try Self.style.parse(rawValue)
        } catch {
            throw TimestampError(value: rawValue)
        }
        self.rawValue = rawValue
    }

    public init(date: Date) {
        let milliseconds = (date.timeIntervalSince1970 * 1000).rounded()
        let seconds = (milliseconds / 1000).rounded(.down)
        let wholeSecond = Date.ISO8601FormatStyle().format(Date(timeIntervalSince1970: seconds))
        let fraction = Int(milliseconds - seconds * 1000)
        self.rawValue = String(wholeSecond.dropLast()) + String(format: ".%03dZ", fraction)
        self.date = Date(timeIntervalSince1970: milliseconds / 1000)
    }

    public init(from decoder: any Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        do {
            try self.init(raw)
        } catch {
            throw DecodingError.dataCorrupted(
                .init(codingPath: decoder.codingPath, debugDescription: "Not a timestamp: \(raw)"))
        }
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }

    public static func < (lhs: Timestamp, rhs: Timestamp) -> Bool {
        lhs.date == rhs.date ? lhs.rawValue < rhs.rawValue : lhs.date < rhs.date
    }

    public static func == (lhs: Timestamp, rhs: Timestamp) -> Bool { lhs.rawValue == rhs.rawValue }

    public func hash(into hasher: inout Hasher) { hasher.combine(rawValue) }
}

public struct TimestampError: Error, Equatable, Sendable {
    public let value: String
}

public struct TaskHandle: Codable, Sendable, Hashable {
    public let rawValue: String

    public init(_ rawValue: String) throws {
        guard rawValue.wholeMatch(of: /tk_[a-z2-7]{16}/) != nil else {
            throw TaskHandleError(value: rawValue)
        }
        self.rawValue = rawValue
    }

    public init(from decoder: any Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        do {
            try self.init(raw)
        } catch {
            throw DecodingError.dataCorrupted(
                .init(codingPath: decoder.codingPath, debugDescription: "Not a task handle: \(raw)"))
        }
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}

public struct TaskHandleError: Error, Equatable, Sendable {
    public let value: String
}
