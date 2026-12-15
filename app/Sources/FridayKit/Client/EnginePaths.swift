import Foundation

public enum EnginePathError: Error, Equatable, CustomStringConvertible {
    case relativeRoot(String)
    case rootInsidePocFolder(String)
    case tooLong(String, Int)

    public var description: String {
        switch self {
        case .relativeRoot(let root):
            return "FRIDAY_ROOT must be an absolute path, got \(root)"
        case .rootInsidePocFolder(let root):
            return "FRIDAY_ROOT must not be inside ~/.friday, got \(root)"
        case .tooLong(let path, let bytes):
            return
                "The engine socket path is \(bytes) bytes, over the \(EnginePaths.maxSocketPathBytes) byte limit: \(path)"
        }
    }
}

public enum EnginePaths {
    public static let maxSocketPathBytes = 103

    public static func socketPath(
        environment: [String: String] = ProcessInfo.processInfo.environment,
        home: URL = FileManager.default.homeDirectoryForCurrentUser
    ) throws -> String {
        let path: String
        if let root = environment["FRIDAY_ROOT"], !root.isEmpty {
            guard root.hasPrefix("/") else { throw EnginePathError.relativeRoot(root) }
            let pocFolder = home.appendingPathComponent(".friday").standardizedFileURL.path
            let normalized = URL(fileURLWithPath: root).standardizedFileURL.path
            if normalized == pocFolder || normalized.hasPrefix(pocFolder + "/") {
                throw EnginePathError.rootInsidePocFolder(root)
            }
            path = normalized + "/app-support/engine.sock"
        } else {
            path = home.standardizedFileURL.path + "/Library/Application Support/Friday/engine.sock"
        }
        let bytes = path.utf8.count
        guard bytes <= maxSocketPathBytes else { throw EnginePathError.tooLong(path, bytes) }
        return path
    }
}
