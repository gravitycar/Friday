import Foundation
import Observation

public enum HandledRange: Equatable, Sendable {
    case recent
    case custom(firstDay: Date, lastDay: Date)
}

public struct HandledFilter: Equatable, Sendable {
    public static let maxSearchLength = 200

    public var range: HandledRange
    public var search: String

    public init(range: HandledRange = .recent, search: String = "") {
        self.range = range
        self.search = search
    }

    public static func capped(_ text: String) -> String {
        var result = ""
        var scalars = 0
        for character in text {
            let count = character.unicodeScalars.count
            if scalars + count > maxSearchLength { break }
            result.append(character)
            scalars += count
        }
        return result
    }

    public func query(calendar: Calendar) -> HandledQuery {
        let trimmed = Self.capped(search.trimmingCharacters(in: .whitespacesAndNewlines))
        let text = trimmed.isEmpty ? nil : trimmed
        switch range {
        case .recent:
            return HandledQuery(from: nil, to: nil, search: text)
        case .custom(let firstDay, let lastDay):
            let start = calendar.startOfDay(for: firstDay)
            guard let end = calendar.date(byAdding: .day, value: 1, to: calendar.startOfDay(for: lastDay)) else {
                preconditionFailure("The calendar could not add a day to \(lastDay)")
            }
            return HandledQuery(from: Timestamp(date: start), to: Timestamp(date: end), search: text)
        }
    }
}

@MainActor
@Observable
public final class HandledFeed {
    public typealias Fetch = @Sendable (HandledQuery) async throws -> HandledList

    public private(set) var state: Loadable<HandledList> = .loading
    public private(set) var filter = HandledFilter()

    public var rows: Loadable<[TaskRow]> { state.map(\.items) }

    @ObservationIgnored private let fetch: Fetch
    @ObservationIgnored private let calendar: Calendar
    @ObservationIgnored private var generation = 0

    public init(fetch: @escaping Fetch, calendar: Calendar = .current) {
        self.fetch = fetch
        self.calendar = calendar
    }

    public convenience init(client: EngineClient, calendar: Calendar = .current) {
        self.init(fetch: { try await client.call(Api.tasksHandled, $0) }, calendar: calendar)
    }

    public func refresh() async {
        let generation = self.generation
        let query = filter.query(calendar: calendar)
        let fetch = self.fetch
        let result = await Loadable.capture { try await fetch(query) }
        if generation != self.generation { return }
        if case .loading = result, case .loaded = state { return }
        state = result
    }

    public func setFilter(_ new: HandledFilter) async {
        if new == filter { return }
        filter = new
        generation += 1
        state = .loading
        await refresh()
    }
}
