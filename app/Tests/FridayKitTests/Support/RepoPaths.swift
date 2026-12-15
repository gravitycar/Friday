import Foundation

enum RepoPaths {
    static let repoRoot: URL = {
        var url = URL(fileURLWithPath: #filePath)
        for _ in 0..<5 { url.deleteLastPathComponent() }
        return url
    }()

    static var schemaURL: URL { repoRoot.appendingPathComponent("contract/friday-api.schema.json") }
    static var fixturesURL: URL { repoRoot.appendingPathComponent("contract/fixtures") }
    static var sourcesURL: URL { repoRoot.appendingPathComponent("app/Sources") }

    static func requireRepoRoot() throws -> URL {
        guard FileManager.default.fileExists(atPath: schemaURL.path) else {
            throw RepoPathError.notFound(schemaURL.path)
        }
        return repoRoot
    }
}

enum RepoPathError: Error {
    case notFound(String)
}
