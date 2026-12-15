import Foundation
import Testing

@testable import FridayKit

@Suite struct ContractFixtureTests {
    private func fixtures() throws -> [ContractFixture] { try ContractFixtures.load() }

    @Test func methodListMatchesTheSchema() throws {
        _ = try RepoPaths.requireRepoRoot()
        let schema = try JSONValue.parse(Data(contentsOf: RepoPaths.schemaURL))
        guard case .array(let names)? = schema["definitions"]?["MethodName"]?["enum"] else {
            Issue.record("schema has no MethodName enum")
            return
        }
        let expected = names.compactMap(\.stringValue).filter { !$0.hasPrefix("mcp.") }
        #expect(Api.all.map(\.name) == expected)
    }

    @Test func everyMethodHasASuccessFixture() throws {
        let all = try fixtures()
        for method in Api.all {
            #expect(all.contains { $0.method == method.name && $0.isSuccess }, "no success fixture for \(method.name)")
        }
    }

    @Test func successResultsDecodeAndRoundTrip() throws {
        for fixture in try fixtures() where fixture.isSuccess {
            guard let name = fixture.method, let method = Api.all.first(where: { $0.name == name }),
                let result = fixture.response["result"]
            else { continue }
            let out = try method.roundTripResult(try result.data())
            #expect(try JSONValue.parse(out) == result.strippingNulls(), "\(fixture.file)")
        }
    }

    @Test func errorResponsesDecode() throws {
        for fixture in try fixtures() where !fixture.isSuccess {
            let data = try #require(fixture.response["error"]).data()
            let error = try ContractCoding.decoder().decode(ApiError.self, from: data)
            #expect(error.code.rawValue == fixture.response["error"]?["code"]?.stringValue, "\(fixture.file)")
        }
    }

    @Test func validRequestsReEncodeExactly() throws {
        for fixture in try fixtures() where fixture.requestValid {
            guard let name = fixture.method, let method = Api.all.first(where: { $0.name == name }),
                let params = fixture.params
            else { continue }
            let out = try method.roundTripParams(try params.data())
            #expect(try JSONValue.parse(out) == params.strippingNulls(), "\(fixture.file)")
        }
    }

    @Test func numericTaskIsRefused() throws {
        let fixture = try #require(try fixtures().first { $0.file == "_envelope/numeric-task.json" })
        let method = try #require(Api.all.first { $0.name == fixture.method })
        #expect(throws: (any Error).self) {
            try method.roundTripParams(try #require(fixture.params).data())
        }
    }

    @Test func noGoodVersionJobDecodes() throws {
        let fixture = try #require(try fixtures().first { $0.file == "jobs.list/no-good-version.json" })
        let list = try ContractCoding.decoder().decode(
            JobList.self, from: try #require(fixture.response["result"]).data())
        #expect(list.jobs.contains { $0.settings == nil && $0.problem != nil })
    }

    @Test func actionDetailDecodes() throws {
        var count = 0
        for fixture in try fixtures() where fixture.folder == "tasks.get" && fixture.isSuccess {
            let detail = try ContractCoding.decoder().decode(
                TaskDetail.self, from: try #require(fixture.response["result"]).data())
            count += detail.outwardActions.count
        }
        #expect(count > 0)
        let json = """
            {"at":"2026-12-13T15:04:05.123Z","action":"push_branch","target":"a!1","result":"done",
             "reason":null,"run_started_at":null,"detail":"pushed 2 commits"}
            """
        let record = try ContractCoding.decoder().decode(ActionRecord.self, from: Data(json.utf8))
        #expect(record.detail == "pushed 2 commits")
    }

    @Test func mcpFixturesAreIgnored() throws {
        #expect(try fixtures().allSatisfy { !$0.folder.hasPrefix("mcp.") })
    }
}
