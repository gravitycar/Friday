import Foundation

struct ContractFixture {
    let file: String
    let folder: String
    let request: JSONValue?
    let requestLine: String?
    let requestValid: Bool
    let response: JSONValue

    var method: String? { request?["method"]?.stringValue }
    var params: JSONValue? { request?["params"] }
    var isSuccess: Bool { response["ok"]?.boolValue == true }
}

enum ContractFixtures {
    static func load() throws -> [ContractFixture] {
        _ = try RepoPaths.requireRepoRoot()
        let manager = FileManager.default
        let folders = try manager.contentsOfDirectory(atPath: RepoPaths.fixturesURL.path).sorted()
        var fixtures: [ContractFixture] = []
        for folder in folders where !folder.hasPrefix("mcp.") {
            let folderURL = RepoPaths.fixturesURL.appendingPathComponent(folder)
            let files = try manager.contentsOfDirectory(atPath: folderURL.path).filter { $0.hasSuffix(".json") }
                .sorted()
            for file in files {
                let label = "\(folder)/\(file)"
                let value = try JSONValue.parse(Data(contentsOf: folderURL.appendingPathComponent(file)))
                guard let response = value["response"] else { throw FixtureError.badShape(label) }
                guard value["request"] != nil || value["request_line"] != nil else {
                    throw FixtureError.badShape(label)
                }
                fixtures.append(
                    ContractFixture(
                        file: label,
                        folder: folder,
                        request: value["request"],
                        requestLine: value["request_line"]?.stringValue,
                        requestValid: value["request_valid"]?.boolValue ?? true,
                        response: response))
            }
        }
        return fixtures
    }
}

enum FixtureError: Error {
    case badShape(String)
}
