import AppKit
import Foundation

public struct OpenFailure: Error, Equatable, Sendable {
    public let message: String
}

public protocol JobFolderOpening: Sendable {
    @MainActor func openInEditor(_ file: URL) throws(OpenFailure)
    @MainActor func showInFinder(_ folder: URL) throws(OpenFailure)
}

public struct WorkspaceJobFolderOpener: JobFolderOpening {
    nonisolated(unsafe) private let fileManager: FileManager

    public init(fileManager: FileManager = .default) {
        self.fileManager = fileManager
    }

    @MainActor
    public func openInEditor(_ file: URL) throws(OpenFailure) {
        try requireExisting(file, directory: false)
        guard file.pathExtension.lowercased() == "md" else {
            throw OpenFailure(message: "\(file.path) is not a .md file.")
        }
        guard NSWorkspace.shared.open(file) else {
            throw OpenFailure(message: "macOS could not open \(file.path).")
        }
    }

    @MainActor
    public func showInFinder(_ folder: URL) throws(OpenFailure) {
        try requireExisting(folder, directory: true)
        NSWorkspace.shared.activateFileViewerSelecting([folder])
    }

    func requireExisting(_ url: URL, directory: Bool) throws(OpenFailure) {
        var isDirectory: ObjCBool = false
        let exists = fileManager.fileExists(atPath: url.path, isDirectory: &isDirectory)
        guard exists, isDirectory.boolValue == directory else {
            throw OpenFailure(message: "\(url.path) is missing.")
        }
    }
}
