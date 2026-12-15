import Foundation

public struct EngineStartError: Error, Equatable, Sendable {
    public let message: String
    public init(_ message: String) { self.message = message }
}

public protocol EngineStarting: Sendable {
    func start() async throws
}

public struct InstallRecord: Decodable, Equatable, Sendable {
    public let version: Int
    public let command: String
}

public struct EngineStarter: EngineStarting {
    public typealias Runner =
        @Sendable (
            _ executable: URL, _ arguments: [String], _ environment: [String: String], _ timeout: Duration
        ) async throws -> (status: Int32, stderr: String)

    public static let timeout: Duration = .seconds(45)

    private let recordPath: Result<String, EngineStartError>
    private let appEnvironment: [String: String]
    private let home: URL
    private let runner: Runner

    public init(
        recordPath: String,
        environment: [String: String],
        home: URL,
        runner: @escaping Runner = EngineStarter.runProcess
    ) {
        self.recordPath = .success(recordPath)
        self.appEnvironment = environment
        self.home = home
        self.runner = runner
    }

    private init(failure: EngineStartError, environment: [String: String], home: URL) {
        self.recordPath = .failure(failure)
        self.appEnvironment = environment
        self.home = home
        self.runner = EngineStarter.runProcess
    }

    public static func live() -> EngineStarter {
        let environment = ProcessInfo.processInfo.environment
        let appHome = FileManager.default.homeDirectoryForCurrentUser
        let home = accountHome() ?? appHome
        do {
            return EngineStarter(
                recordPath: try EnginePaths.installRecordPath(environment: environment, home: appHome),
                environment: environment, home: home)
        } catch {
            return EngineStarter(
                failure: EngineStartError("\(error)"), environment: environment, home: home)
        }
    }

    static func accountHome() -> URL? {
        guard let entry = getpwuid(getuid()), let directory = entry.pointee.pw_dir else { return nil }
        return URL(fileURLWithPath: String(cString: directory))
    }

    public func readRecord() throws -> InstallRecord {
        let path = try recordPath.get()
        guard FileManager.default.fileExists(atPath: path) else {
            throw EngineStartError(StatusText.notInstalled)
        }
        let record: InstallRecord
        do {
            let data = try Data(contentsOf: URL(fileURLWithPath: path))
            record = try ContractCoding.decoder().decode(InstallRecord.self, from: data)
        } catch {
            throw EngineStartError(
                "Friday could not read \(path): \(error.localizedDescription). Run friday install again.")
        }
        guard record.version == 1 else {
            throw EngineStartError(
                "\(path) has version \(record.version); this app reads version 1. Run friday install again.")
        }
        try checkCommand(record.command, recordPath: path)
        return record
    }

    public static let launcherMarker = "# Written by friday install. Do not edit; run friday install again."

    private func checkCommand(_ command: String, recordPath: String) throws {
        let expected = home.appendingPathComponent(".local/bin/friday").path
        let refusal = EngineStartError(
            "The engine command \(command) named in \(recordPath) is missing or is not the one friday install writes. Run friday install again."
        )
        guard command == expected else { throw refusal }
        for folder in [home.path, home.path + "/.local", home.path + "/.local/bin"] {
            var folderInfo = stat()
            guard lstat(folder, &folderInfo) == 0,
                (folderInfo.st_mode & S_IFMT) == S_IFDIR,
                folderInfo.st_uid == getuid(),
                (folderInfo.st_mode & 0o022) == 0
            else { throw refusal }
        }
        var info = stat()
        guard lstat(command, &info) == 0,
            (info.st_mode & S_IFMT) == S_IFREG,
            info.st_uid == getuid(),
            (info.st_mode & 0o022) == 0,
            FileManager.default.isExecutableFile(atPath: command),
            let data = FileManager.default.contents(atPath: command),
            String(decoding: data, as: UTF8.self).split(separator: "\n", omittingEmptySubsequences: false).dropFirst()
                .first.map(String.init) == Self.launcherMarker
        else { throw refusal }
    }

    public func childEnvironment() -> [String: String] {
        var environment = [
            "HOME": home.path,
            "PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
        ]
        if let root = appEnvironment["FRIDAY_ROOT"], !root.isEmpty {
            environment["FRIDAY_ROOT"] = root
        }
        return environment
    }

    public func start() async throws {
        let record = try readRecord()
        let outcome: (status: Int32, stderr: String)
        do {
            outcome = try await runner(
                URL(fileURLWithPath: record.command), ["start"], childEnvironment(), Self.timeout)
        } catch let error as EngineStartError {
            throw error
        } catch {
            throw EngineStartError("Friday could not run \(record.command): \(error.localizedDescription)")
        }
        guard outcome.status == 0 else {
            let detail = outcome.stderr.trimmingCharacters(in: .whitespacesAndNewlines)
            throw EngineStartError(
                detail.isEmpty ? "The engine did not start (exit \(outcome.status))." : detail)
        }
    }

    static let killGrace: Duration = .seconds(3)

    public static let runProcess: Runner = { executable, arguments, environment, timeout in
        let killGrace = EngineStarter.killGrace
        let process = Process()
        process.executableURL = executable
        process.arguments = arguments
        process.environment = environment
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = FileHandle.nullDevice
        let errors = Pipe()
        process.standardError = errors

        let timedOut = TimeoutFlag()
        let exited = AsyncStream<Void>.makeStream()
        process.terminationHandler = { _ in
            exited.continuation.yield()
            exited.continuation.finish()
        }
        do {
            try process.run()
        } catch {
            throw EngineStartError("Friday could not run \(executable.path): \(error.localizedDescription)")
        }
        let reader = Task.detached { errors.fileHandleForReading.readDataToEndOfFile() }
        let watchdog = Task {
            try await Task.sleep(for: timeout)
            timedOut.set()
            process.terminate()
            try await Task.sleep(for: killGrace)
            if process.isRunning { kill(process.processIdentifier, SIGKILL) }
        }
        for await _ in exited.stream { break }
        watchdog.cancel()
        let data = await reader.value
        if timedOut.value {
            let seconds = max(
                1,
                Int((Double(timeout.components.seconds) + Double(timeout.components.attoseconds) / 1e18).rounded(.up)))
            throw EngineStartError(
                "The engine did not start within \(seconds) s. See ~/Library/Logs/Friday/engine.stderr.log."
            )
        }
        return (process.terminationStatus, String(decoding: data, as: UTF8.self))
    }
}

private final class TimeoutFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var flag = false

    func set() {
        lock.lock()
        flag = true
        lock.unlock()
    }

    var value: Bool {
        lock.lock()
        defer { lock.unlock() }
        return flag
    }
}
