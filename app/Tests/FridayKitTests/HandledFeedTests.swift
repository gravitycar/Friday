import Foundation
import Testing

@testable import FridayKit

private func encoded(_ query: HandledQuery) throws -> JSONValue {
    try JSONValue.parse(ContractCoding.encoder().encode(query))
}

private struct SchemaShapeError: Error {}

@Suite struct HandledFilterTests {
    @Test func defaultSendsNoRange() throws {
        let query = HandledFilter().query(calendar: losAngeles())
        #expect(try encoded(query) == .object([:]))
    }

    @Test func searchIsSent() throws {
        let query = HandledFilter(search: "ion").query(calendar: losAngeles())
        #expect(try encoded(query) == .object(["search": .string("ion")]))
    }

    @Test(arguments: ["", " ", "\n\t  \n"])
    func blankSearchIsOmitted(_ search: String) throws {
        let query = HandledFilter(search: search).query(calendar: losAngeles())
        #expect(query.search == nil)
        #expect(try encoded(query) == .object([:]))
    }

    @Test func searchIsTrimmed() {
        #expect(HandledFilter(search: " ion \n").query(calendar: losAngeles()).search == "ion")
    }

    @Test func searchIsCappedAtTwoHundredCharacters() {
        let long = String(repeating: "a", count: 250)
        let search = HandledFilter(search: long).query(calendar: losAngeles()).search
        #expect(search?.count == 200)
        #expect(HandledFilter.maxSearchLength == 200)
    }

    @Test func searchCapCountsCharactersNotBytes() {
        let long = String(repeating: "é", count: 250)
        #expect(HandledFilter(search: long).query(calendar: losAngeles()).search?.count == 200)
    }

    @Test func searchCapCountsCodePointsAndKeepsSymbolsWhole() {
        let thumbs = "\u{1F44D}\u{1F3FD}"
        let search = HandledFilter(search: String(repeating: thumbs, count: 200)).query(calendar: losAngeles()).search
        #expect(search?.unicodeScalars.count == 200)
        #expect(search == String(repeating: thumbs, count: 100))
    }

    @Test func oddScalarLimitStopsBeforeASplitSymbol() {
        let text = "a" + String(repeating: "\u{1F44D}\u{1F3FD}", count: 120)
        let capped = HandledFilter.capped(text)
        #expect(capped.unicodeScalars.count == 199)
        #expect(text.hasPrefix(capped))
    }

    @Test(arguments: [
        "\u{1F1FA}\u{1F1F8}",
        "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{200D}\u{1F466}",
        "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}",
    ])
    func aSymbolAtTheBoundaryIsNeverSplit(_ symbol: String) {
        let width = symbol.unicodeScalars.count
        for padding in (200 - width - 1)...200 {
            let text = String(repeating: "a", count: padding) + symbol
            let capped = HandledFilter.capped(text)
            let expected = padding + width <= 200 ? text : String(repeating: "a", count: padding)
            #expect(capped == expected)
            #expect(capped.unicodeScalars.count <= 200)
        }
    }

    @Test func combiningMarksStayWithTheirBase() {
        let accented = "e\u{301}"
        let fits = String(repeating: "a", count: 198) + accented + accented
        #expect(HandledFilter.capped(fits) == String(repeating: "a", count: 198) + accented)
        let stacked = String(repeating: "a", count: 199) + "e\u{301}\u{323}"
        #expect(HandledFilter.capped(stacked) == String(repeating: "a", count: 199))
        let many = String(repeating: accented, count: 150)
        let capped = HandledFilter.capped(many)
        #expect(capped == String(repeating: accented, count: 100))
        #expect(capped.unicodeScalars.first == "e")
    }

    @Test func theCappedQueryIsWithinTheSchemasSearchLimit() throws {
        let limit = try Self.schemaSearchLimit()
        #expect(limit == HandledFilter.maxSearchLength)
        let inputs = [
            String(repeating: "\u{1F44D}\u{1F3FD}", count: 250),
            String(repeating: "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{200D}\u{1F466}", count: 50),
            String(repeating: "\u{1F1FA}\u{1F1F8}", count: 150),
            String(repeating: "e\u{301}", count: 250),
            String(repeating: "a", count: 500),
        ]
        for input in inputs {
            let sent = try encoded(HandledFilter(search: input).query(calendar: losAngeles()))
            guard case .object(let params) = sent, case .string(let search)? = params["search"] else {
                Issue.record("search missing from \(sent)")
                continue
            }
            #expect(search.unicodeScalars.count <= limit)
            #expect(!search.isEmpty)
        }
    }

    private static func schemaSearchLimit() throws -> Int {
        let schema = try JSONValue.parse(Data(contentsOf: RepoPaths.schemaURL))
        guard case .object(let root) = schema,
            case .object(let definitions)? = root["definitions"],
            case .object(let query)? = definitions["HandledQuery"],
            case .object(let properties)? = query["properties"],
            case .object(let search)? = properties["search"],
            case .number(let limit)? = search["maxLength"]
        else {
            throw SchemaShapeError()
        }
        return Int(limit)
    }

    @Test func searchIsCappedAfterTrimming() {
        let padded = String(repeating: " ", count: 10) + String(repeating: "b", count: 250)
        let search = HandledFilter(search: padded).query(calendar: losAngeles()).search
        #expect(search == String(repeating: "b", count: 200))
    }

    @Test func customRangeUsesLocalMidnights() throws {
        let calendar = losAngeles()
        let first = try #require(calendar.date(from: DateComponents(year: 2026, month: 12, day: 1, hour: 15)))
        let last = try #require(calendar.date(from: DateComponents(year: 2026, month: 12, day: 3, hour: 9)))
        let query = HandledFilter(range: .custom(firstDay: first, lastDay: last)).query(calendar: calendar)
        #expect(query.from?.rawValue == "2026-12-01T08:00:00.000Z")
        #expect(query.to?.rawValue == "2026-12-04T08:00:00.000Z")
    }

    @Test func oneDayRangeCoversTheWholeLocalDay() throws {
        let calendar = losAngeles()
        let day = try #require(calendar.date(from: DateComponents(year: 2026, month: 12, day: 9, hour: 22)))
        let query = HandledFilter(range: .custom(firstDay: day, lastDay: day)).query(calendar: calendar)
        let from = try #require(query.from).date
        let to = try #require(query.to).date
        #expect(to.timeIntervalSince(from) == 24 * 3600)
    }

    @Test func rangeAcrossDaylightSavingEndsAtLocalMidnight() throws {
        let calendar = losAngeles()
        let day = try #require(calendar.date(from: DateComponents(year: 2026, month: 3, day: 8, hour: 12)))
        let query = HandledFilter(range: .custom(firstDay: day, lastDay: day)).query(calendar: calendar)
        #expect(query.from?.rawValue == "2026-03-08T08:00:00.000Z")
        #expect(query.to?.rawValue == "2026-03-09T07:00:00.000Z")
    }

    @Test func customRangeWithSearchSendsBoth() throws {
        let calendar = losAngeles()
        let day = try #require(calendar.date(from: DateComponents(year: 2026, month: 12, day: 1)))
        let query = HandledFilter(range: .custom(firstDay: day, lastDay: day), search: "x").query(calendar: calendar)
        #expect(query.search == "x")
        #expect(query.from != nil && query.to != nil)
    }
}

@MainActor
@Suite struct HandledFeedTests {
    private func replayServer() throws -> FakeEngineServer {
        try FakeEngineServer(reply: FakeEngineServer.fixtureReplay(try ContractFixtures.load()))
    }

    @Test func defaultRangeLoadsTheFixtureItems() async throws {
        let server = try replayServer()
        defer { server.stop() }
        let feed = HandledFeed(client: fixtureClient(server), calendar: losAngeles())
        await feed.refresh()
        let expected = try fixtureRows(folder: "tasks.handled", file: "default-range.json").map(\.name)
        guard case .loaded(let rows) = feed.rows else {
            Issue.record("not loaded: \(feed.state)")
            return
        }
        #expect(rows.map(\.name) == expected)
        let request = try JSONValue.parse(try #require(server.requests.first))
        #expect(request["method"]?.stringValue == "tasks.handled")
        #expect(request["params"] == .object([:]))
    }

    @Test func searchFilterLoadsTheSearchFixture() async throws {
        let server = try replayServer()
        defer { server.stop() }
        let feed = HandledFeed(client: fixtureClient(server), calendar: losAngeles())
        await feed.refresh()
        await feed.setFilter(HandledFilter(search: "ion"))
        let expected = try fixtureRows(folder: "tasks.handled", file: "search.json").map(\.name)
        guard case .loaded(let rows) = feed.rows else {
            Issue.record("not loaded: \(feed.state)")
            return
        }
        #expect(rows.map(\.name) == expected)
        let request = try JSONValue.parse(try #require(server.requests.last))
        #expect(request["params"] == .object(["search": .string("ion")]))
    }

    @Test func newFilterShowsProgressUntilItsResultArrives() async throws {
        let hold = Hold()
        let list = try RowBuilder.handledList(try RowBuilder.rows(2))
        let feed = HandledFeed(
            fetch: { query in
                if query.search != nil { await hold.wait() }
                return list
            }, calendar: losAngeles())
        await feed.refresh()
        #expect(feed.rows == .loaded(try RowBuilder.rows(2)))
        let change = Task { await feed.setFilter(HandledFilter(search: "ion")) }
        await settle { await hold.arrivals == 1 }
        #expect(feed.state == .loading)
        await hold.release()
        await change.value
        #expect(feed.rows == .loaded(try RowBuilder.rows(2)))
    }

    @Test func staleResultIsDropped() async throws {
        let hold = Hold()
        let stale = try RowBuilder.handledList([try RowBuilder.row(1, name: "stale")])
        let fresh = try RowBuilder.handledList([try RowBuilder.row(2, name: "fresh")], search: "ion")
        let feed = HandledFeed(
            fetch: { query in
                if query.search == nil {
                    await hold.wait()
                    return stale
                }
                return fresh
            }, calendar: losAngeles())
        let first = Task { await feed.refresh() }
        await settle { await hold.arrivals == 1 }
        await feed.setFilter(HandledFilter(search: "ion"))
        await hold.release()
        await first.value
        #expect(feed.state == .loaded(fresh))
    }

    @Test func staleFailureIsDroppedToo() async throws {
        let hold = Hold()
        let fresh = try RowBuilder.handledList([try RowBuilder.row(2)], search: "ion")
        let feed = HandledFeed(
            fetch: { query in
                if query.search == nil {
                    await hold.wait()
                    throw EngineClientError.unreachable(socketPath: "s", reason: "down")
                }
                return fresh
            }, calendar: losAngeles())
        let first = Task { await feed.refresh() }
        await settle { await hold.arrivals == 1 }
        await feed.setFilter(HandledFilter(search: "ion"))
        await hold.release()
        await first.value
        #expect(feed.state == .loaded(fresh))
    }

    @Test func sameFilterDoesNothing() async throws {
        let script = Script<HandledList>(.success(try RowBuilder.handledList([])))
        let feed = HandledFeed(fetch: { _ in try await script.run() }, calendar: losAngeles())
        await feed.setFilter(feed.filter)
        #expect(await script.calls == 0)
        #expect(feed.state == .loading)
    }

    @Test func engineRefusalShowsItsMessage() async {
        let message = "The start of the range must be before its end."
        let feed = HandledFeed(
            fetch: { _ in throw EngineClientError.api(ApiError(code: .invalidValue, message: message)) },
            calendar: losAngeles())
        await feed.refresh()
        #expect(feed.rows == .failed(message))
    }

    @Test func cancellationKeepsTheLoadedList() async throws {
        let script = Script<HandledList>(.success(try RowBuilder.handledList(try RowBuilder.rows(1))))
        let feed = HandledFeed(fetch: { _ in try await script.run() }, calendar: losAngeles())
        await feed.refresh()
        await script.set(.failure(CancellationError()))
        await feed.refresh()
        #expect(feed.rows == .loaded(try RowBuilder.rows(1)))
    }

    @Test func rowsMapsLoadStates() {
        let feed = HandledFeed(fetch: { _ in throw CancellationError() }, calendar: losAngeles())
        #expect(feed.rows == .loading)
    }
}
