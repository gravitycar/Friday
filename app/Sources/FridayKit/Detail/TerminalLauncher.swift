import Foundation

public protocol TerminalOpening: Sendable {
    func open(_ command: String) async throws
}

public struct TerminalError: Error, Equatable, Sendable {
    public let message: String
    public init(_ message: String) { self.message = message }
}

public func appleScriptLiteral(_ text: String) -> String {
    "\"" + text.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"") + "\""
}

public struct TerminalLauncher: TerminalOpening {
    public typealias Runner =
        @Sendable (_ executable: URL, _ arguments: [String]) async throws -> (
            status: Int32, stderr: String
        )

    public static let osascript = URL(fileURLWithPath: "/usr/bin/osascript")

    private let runner: Runner

    public init(runner: @escaping Runner = TerminalLauncher.runProcess) {
        self.runner = runner
    }

    public static func arguments(for command: String) throws -> [String] {
        if command.isEmpty || command.unicodeScalars.contains(where: { $0 == "\n" || $0 == "\r" || $0 == "\0" }) {
            throw TerminalError("The engine's resume command is not a single line.")
        }
        return [
            "-e", "tell application \"Terminal\" to do script \(appleScriptLiteral(command))",
            "-e", "tell application \"Terminal\" to activate",
        ]
    }

    public func open(_ command: String) async throws {
        let arguments = try Self.arguments(for: command)
        let outcome = try await runner(Self.osascript, arguments)
        guard outcome.status == 0 else {
            if outcome.stderr.contains("-1743") {
                throw TerminalError(
                    "Friday is not allowed to control Terminal. Allow it in System Settings, Privacy & Security, Automation."
                )
            }
            throw TerminalError(
                "Terminal did not open: \(outcome.stderr.trimmingCharacters(in: .whitespacesAndNewlines))")
        }
    }

    public static let runProcess: Runner = { executable, arguments in
        try await withCheckedThrowingContinuation { continuation in
            let process = Process()
            process.executableURL = executable
            process.arguments = arguments
            process.standardInput = FileHandle.nullDevice
            process.standardOutput = FileHandle.nullDevice
            let errors = Pipe()
            process.standardError = errors
            process.terminationHandler = { finished in
                let data = errors.fileHandleForReading.readDataToEndOfFile()
                continuation.resume(
                    returning: (finished.terminationStatus, String(decoding: data, as: UTF8.self)))
            }
            do {
                try process.run()
            } catch {
                continuation.resume(
                    throwing: TerminalError("Friday could not start osascript: \(error.localizedDescription)"))
            }
        }
    }
}
