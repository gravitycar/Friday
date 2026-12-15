import AppKit
import Foundation

public enum OpenTarget: Equatable, Sendable {
    case web(URL)
    case file(URL)

    public init?(_ refUrl: String?) {
        guard let refUrl, let url = URL(string: refUrl), let scheme = url.scheme?.lowercased() else { return nil }
        switch scheme {
        case "https":
            guard let host = url.host, !host.isEmpty else { return nil }
            self = .web(url)
        case "file":
            guard url.path.hasPrefix("/") else { return nil }
            self = .file(url)
        default:
            return nil
        }
    }
}

public struct OpenError: Error, Equatable, Sendable {
    public let message: String
    public init(message: String) { self.message = message }
}

public protocol URLOpening: Sendable {
    @MainActor func open(_ target: OpenTarget) throws
}

public struct WorkspaceOpener: URLOpening {
    public init() {}

    @MainActor public func open(_ target: OpenTarget) throws {
        switch target {
        case .web(let url):
            if !NSWorkspace.shared.open(url) { throw OpenError(message: "macOS could not open the link.") }
        case .file(let url):
            NSWorkspace.shared.activateFileViewerSelecting([url])
        }
    }
}
