import Foundation
import Testing

@testable import FridayKit

private struct Call: Sendable, Equatable {
    let executable: String
    let arguments: [String]
    let environment: [String: String]
    let timeout: Duration
}

private final class Calls: @unchecked Sendable {
    private let lock = NSLock()
    private var recorded: [Call] = []
    var all: [Call] { lock.withLock { recorded } }
    func add(_ call: Call) { lock.withLock { recorded.append(call) } }
}

@Suite struct EngineStarterTests {
    private let commandName = ".local/bin/friday"
    private let stubScript = "#!/bin/sh\n\(EngineStarter.launcherMarker)\nexit 0\n"

    private func record(_ folder: TempFolder, command: String, version: Int = 1, extra: String = "") throws -> String {
        let body = "{\"version\":\(version),\"command\":\"\(command)\"\(extra)}"
        return try folder.write("install.json", body).path
    }

    private func starter(
        path: String, home: URL, environment: [String: String] = [:], calls: Calls = Calls(),
        status: Int32 = 0, stderr: String = ""
    ) -> EngineStarter {
        EngineStarter(
            recordPath: path, environment: environment, home: home,
            runner: { executable, arguments, env, timeout in
                calls.add(Call(executable: executable.path, arguments: arguments, environment: env, timeout: timeout))
                return (status, stderr)
            })
    }

    private func failure(_ starter: EngineStarter) async -> String? {
        do {
            try await starter.start()
            return nil
        } catch let error as EngineStartError {
            return error.message
        } catch {
            return "unexpected \(error)"
        }
    }

    @Test func runsTheRecordedCommandWithStartAndTheFortyFiveSecondLimit() async throws {
        let folder = try TempFolder()
        let command = try folder.write(commandName, stubScript, mode: 0o755)
        let path = try record(folder, command: command.path, extra: ",\"poc_bin\":\"/x\",\"other\":[1]")
        let calls = Calls()
        try await starter(path: path, home: folder.url, calls: calls).start()
        #expect(calls.all.count == 1)
        #expect(calls.all[0].executable == command.path)
        #expect(calls.all[0].arguments == ["start"])
        #expect(calls.all[0].timeout == .seconds(45))
        #expect(EngineStarter.timeout == .seconds(45))
    }

    @Test func theChildGetsOnlyHomePathAndTheRootOverride() async throws {
        let folder = try TempFolder()
        let command = try folder.write(commandName, stubScript, mode: 0o755)
        let path = try record(folder, command: command.path)
        let calls = Calls()
        let environment = ["FRIDAY_PROCESS": "poc", "FRIDAY_ROOT": "/tmp/fr", "SECRET": "s", "PATH": "/evil"]
        try await starter(path: path, home: folder.url, environment: environment, calls: calls).start()
        #expect(
            calls.all[0].environment == [
                "HOME": folder.url.path, "PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "FRIDAY_ROOT": "/tmp/fr",
            ])
    }

    @Test(arguments: [[String: String](), ["FRIDAY_ROOT": ""]])
    func withoutARootOverrideOnlyHomeAndPathPass(environment: [String: String]) async throws {
        let folder = try TempFolder()
        let command = try folder.write(commandName, stubScript, mode: 0o755)
        let path = try record(folder, command: command.path)
        let calls = Calls()
        try await starter(path: path, home: folder.url, environment: environment, calls: calls).start()
        #expect(Set(calls.all[0].environment.keys) == ["HOME", "PATH"])
    }

    @Test func aMissingRecordSaysTheEngineIsNotInstalled() async throws {
        let folder = try TempFolder()
        let message = await failure(
            starter(path: folder.url.appendingPathComponent("install.json").path, home: folder.url))
        #expect(message == StatusText.notInstalled)
    }

    @Test(arguments: ["{", "", "[]", "{\"version\":1}", "{\"version\":\"1\",\"command\":\"/bin/sh\"}"])
    func aMalformedRecordNamesThePathAndHowToFixIt(body: String) async throws {
        let folder = try TempFolder()
        let path = try folder.write("install.json", body).path
        let calls = Calls()
        let message = try #require(await failure(starter(path: path, home: folder.url, calls: calls)))
        #expect(message.contains(path))
        #expect(message.contains("Run friday install again"))
        #expect(calls.all.isEmpty)
    }

    @Test func aWrongVersionNamesTheVersion() async throws {
        let folder = try TempFolder()
        let command = try folder.write(commandName, stubScript, mode: 0o755)
        let path = try record(folder, command: command.path, version: 2)
        let calls = Calls()
        let message = try #require(await failure(starter(path: path, home: folder.url, calls: calls)))
        #expect(message.contains("version 2"))
        #expect(message.contains(path))
        #expect(calls.all.isEmpty)
    }

    @Test func aRelativeCommandIsRefused() async throws {
        let folder = try TempFolder()
        let path = try record(folder, command: "friday")
        let calls = Calls()
        let message = try #require(await failure(starter(path: path, home: folder.url, calls: calls)))
        #expect(message.contains("The engine command friday"))
        #expect(message.contains("Run friday install again"))
        #expect(calls.all.isEmpty)
    }

    @Test func aMissingCommandIsRefused() async throws {
        let folder = try TempFolder()
        let missing = folder.url.appendingPathComponent(".local/bin/friday").path
        let path = try record(folder, command: missing)
        let message = try #require(await failure(starter(path: path, home: folder.url)))
        #expect(message.contains(missing))
    }

    @Test func aCommandThatIsNotExecutableIsRefused() async throws {
        let folder = try TempFolder()
        let command = try folder.write("friday", stubScript, mode: 0o644)
        let path = try record(folder, command: command.path)
        let calls = Calls()
        let message = try #require(await failure(starter(path: path, home: folder.url, calls: calls)))
        #expect(message.contains(command.path))
        #expect(calls.all.isEmpty)
    }

    private func refusal(_ folder: TempFolder, command: String) async throws {
        let path = try record(folder, command: command)
        let calls = Calls()
        let message = try #require(await failure(starter(path: path, home: folder.url, calls: calls)))
        #expect(message.contains("Run friday install again"))
        #expect(calls.all.isEmpty)
    }

    @Test func aCommandOutsideTheInstallerPathIsRefused() async throws {
        let folder = try TempFolder()
        let other = try folder.write("elsewhere/friday", stubScript, mode: 0o755)
        try await refusal(folder, command: other.path)
    }

    @Test func aSymlinkedCommandIsRefused() async throws {
        let folder = try TempFolder()
        let real = try folder.write("real-friday", stubScript, mode: 0o755)
        let link = folder.url.appendingPathComponent(commandName)
        try FileManager.default.createDirectory(
            at: link.deletingLastPathComponent(), withIntermediateDirectories: true)
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: real)
        try await refusal(folder, command: link.path)
    }

    @Test(arguments: [0o775, 0o757])
    func aGroupOrWorldWritableCommandIsRefused(mode: Int) async throws {
        let folder = try TempFolder()
        let command = try folder.write(commandName, stubScript, mode: mode)
        try await refusal(folder, command: command.path)
    }

    @Test func aSymlinkedLauncherFolderIsRefused() async throws {
        let folder = try TempFolder()
        let elsewhere = folder.url.appendingPathComponent("elsewhere")
        try FileManager.default.createDirectory(at: elsewhere, withIntermediateDirectories: true)
        let command = try folder.write("elsewhere/friday", stubScript, mode: 0o755)
        let local = folder.url.appendingPathComponent(".local")
        try FileManager.default.createDirectory(at: local, withIntermediateDirectories: true)
        try FileManager.default.createSymbolicLink(
            at: local.appendingPathComponent("bin"), withDestinationURL: elsewhere)
        _ = command
        try await refusal(folder, command: local.appendingPathComponent("bin/friday").path)
    }

    @Test func aSymlinkedLocalFolderIsRefused() async throws {
        let folder = try TempFolder()
        let elsewhere = folder.url.appendingPathComponent("elsewhere")
        try FileManager.default.createDirectory(at: elsewhere, withIntermediateDirectories: true)
        _ = try folder.write("elsewhere/bin/friday", stubScript, mode: 0o755)
        try FileManager.default.createSymbolicLink(
            at: folder.url.appendingPathComponent(".local"), withDestinationURL: elsewhere)
        try await refusal(folder, command: folder.url.appendingPathComponent(commandName).path)
    }

    @Test func aMissingLauncherFolderGivesTheReinstallMessage() async throws {
        let folder = try TempFolder()
        try FileManager.default.createDirectory(
            at: folder.url.appendingPathComponent(".local"), withIntermediateDirectories: true)
        try await refusal(folder, command: folder.url.appendingPathComponent(commandName).path)
    }

    @Test func aWritableLauncherFolderIsRefused() async throws {
        let folder = try TempFolder()
        let command = try folder.write(commandName, stubScript, mode: 0o755)
        let bin = command.deletingLastPathComponent().path
        try FileManager.default.setAttributes([.posixPermissions: 0o777], ofItemAtPath: bin)
        defer { try? FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: bin) }
        try await refusal(folder, command: command.path)
    }

    @Test func aWritableLocalFolderIsRefused() async throws {
        let folder = try TempFolder()
        let command = try folder.write(commandName, stubScript, mode: 0o755)
        let local = folder.url.appendingPathComponent(".local").path
        try FileManager.default.setAttributes([.posixPermissions: 0o775], ofItemAtPath: local)
        try await refusal(folder, command: command.path)
    }

    @Test func aWritableHomeFolderIsRefused() async throws {
        let folder = try TempFolder()
        let command = try folder.write(commandName, stubScript, mode: 0o755)
        try FileManager.default.setAttributes([.posixPermissions: 0o777], ofItemAtPath: folder.url.path)
        try await refusal(folder, command: command.path)
    }

    @Test func theAccountHomeComesFromTheUserDatabase() throws {
        let home = try #require(EngineStarter.accountHome())
        #expect(home.path.hasPrefix("/"))
    }

    @Test(arguments: ["#!/bin/sh\nexit 0\n", "#!/bin/sh\n# something else\nexit 0\n", "#!/bin/sh\n"])
    func aCommandWithoutTheLauncherMarkerOnLineTwoIsRefused(body: String) async throws {
        let folder = try TempFolder()
        let command = try folder.write(commandName, body, mode: 0o755)
        try await refusal(folder, command: command.path)
    }

    @Test func theMarkerEqualsTheLineTheEngineLauncherWrites() throws {
        let root = try RepoPaths.requireRepoRoot()
        let source = try String(
            contentsOf: root.appendingPathComponent("engine/src/service/launcher.ts"), encoding: .utf8)
        let line = try #require(
            source.split(separator: "\n").first { $0.hasPrefix("export const LAUNCHER_MARKER = '") })
        let literal = line.dropFirst("export const LAUNCHER_MARKER = '".count).dropLast(2)
        #expect(String(literal) == EngineStarter.launcherMarker)
    }

    @Test func aNonZeroExitShowsTheTrimmedStderr() async throws {
        let folder = try TempFolder()
        let command = try folder.write(commandName, stubScript, mode: 0o755)
        let path = try record(folder, command: command.path)
        let message = await failure(
            starter(path: path, home: folder.url, status: 1, stderr: "Friday's engine is not installed. Run it.\n\n"))
        #expect(message == "Friday's engine is not installed. Run it.")
    }

    @Test func aSilentFailureNamesTheExitStatus() async throws {
        let folder = try TempFolder()
        let command = try folder.write(commandName, stubScript, mode: 0o755)
        let path = try record(folder, command: command.path)
        let message = await failure(starter(path: path, home: folder.url, status: 3, stderr: " \n"))
        #expect(message == "The engine did not start (exit 3).")
    }

    @Test func aRunnerThatCannotLaunchIsReportedWithTheCommand() async throws {
        let folder = try TempFolder()
        let command = try folder.write(commandName, stubScript, mode: 0o755)
        let path = try record(folder, command: command.path)
        struct Boom: Error {}
        let broken = EngineStarter(
            recordPath: path, environment: [:], home: folder.url, runner: { _, _, _, _ in throw Boom() })
        let message = try #require(await failure(broken))
        #expect(message.hasPrefix("Friday could not run \(command.path)"))
    }

    @Test func aRunnerFailureThatIsAlreadyAnEngineStartErrorPassesThrough() async throws {
        let folder = try TempFolder()
        let command = try folder.write(commandName, stubScript, mode: 0o755)
        let path = try record(folder, command: command.path)
        let broken = EngineStarter(
            recordPath: path, environment: [:], home: folder.url,
            runner: { _, _, _, _ in throw EngineStartError("slow") })
        #expect(await failure(broken) == "slow")
    }

    @Test func theRealRunnerRunsOnlyTheStubWithAMinimalEnvironment() async throws {
        let folder = try TempFolder()
        let out = folder.url.appendingPathComponent("seen.txt").path
        let script = """
            #!/bin/sh
            \(EngineStarter.launcherMarker)
            echo "args=$*" > "\(out)"
            echo "HOME=$HOME" >> "\(out)"
            echo "PATH=$PATH" >> "\(out)"
            echo "ROOT=$FRIDAY_ROOT" >> "\(out)"
            echo "SECRET=${SECRET-unset}" >> "\(out)"
            echo "PROCESS=${FRIDAY_PROCESS-unset}" >> "\(out)"
            echo "stdin=$(/bin/cat | /usr/bin/wc -c | /usr/bin/tr -d ' ')" >> "\(out)"
            exit 0
            """
        let command = try folder.write(commandName, script, mode: 0o755)
        let path = try record(folder, command: command.path)
        let real = EngineStarter(
            recordPath: path,
            environment: ["FRIDAY_ROOT": "/tmp/fr", "SECRET": "s", "FRIDAY_PROCESS": "poc"], home: folder.url)
        try await real.start()
        let seen = try String(contentsOfFile: out, encoding: .utf8)
        #expect(seen.contains("args=start\n"))
        #expect(seen.contains("HOME=\(folder.url.path)\n"))
        #expect(seen.contains("PATH=/usr/bin:/bin:/usr/sbin:/sbin\n"))
        #expect(seen.contains("ROOT=/tmp/fr\n"))
        #expect(seen.contains("SECRET=unset\n"))
        #expect(seen.contains("PROCESS=unset\n"))
        #expect(seen.contains("stdin=0\n"))
    }

    @Test func theRealRunnerShowsStderrOfAFailingStub() async throws {
        let folder = try TempFolder()
        let command = try folder.write(
            commandName, "#!/bin/sh\n\(EngineStarter.launcherMarker)\necho 'it broke' >&2\nexit 4\n", mode: 0o755)
        let path = try record(folder, command: command.path)
        let real = EngineStarter(recordPath: path, environment: [:], home: folder.url)
        #expect(await failure(real) == "it broke")
    }

    @Test func theRealRunnerReportsALaunchFailure() async throws {
        let folder = try TempFolder()
        let notProgram = try folder.write("friday", "plain text, no shebang\n", mode: 0o755)
        let outcome = await Task { () -> String? in
            do {
                _ = try await EngineStarter.runProcess(notProgram, ["start"], [:], .seconds(5))
                return nil
            } catch let error as EngineStartError {
                return error.message
            } catch {
                return "unexpected \(error)"
            }
        }.value
        let message = try #require(outcome)
        #expect(message.hasPrefix("Friday could not run \(notProgram.path)"))
    }

    @Test(.timeLimit(.minutes(1))) func aChildThatOutlivesTheLimitIsTerminatedWithTheTimeoutMessage() async throws {
        let folder = try TempFolder()
        let pidFile = folder.url.appendingPathComponent("pid").path
        let script =
            "#!/bin/sh\necho $$ > \"\(pidFile).tmp\"\nmv \"\(pidFile).tmp\" \"\(pidFile)\"\nexec /bin/sleep 30\n"
        let command = try folder.write("friday", script, mode: 0o755)
        let started = ContinuousClock.now
        var message: String?
        do {
            _ = try await EngineStarter.runProcess(command, ["start"], [:], .seconds(5))
        } catch let error as EngineStartError {
            message = error.message
        }
        #expect(ContinuousClock.now - started < .seconds(20))
        #expect(message == "The engine did not start within 5 s. See ~/Library/Logs/Friday/engine.stderr.log.")
        var recorded: Int32?
        for _ in 0..<250 where recorded == nil {
            if let text = try? String(contentsOfFile: pidFile, encoding: .utf8) {
                recorded = Int32(text.trimmingCharacters(in: .whitespacesAndNewlines))
            }
            if recorded == nil { try await Task.sleep(for: .milliseconds(20)) }
        }
        let pid = try #require(recorded)
        var gone = false
        for _ in 0..<100 {
            if kill(pid, 0) != 0 {
                gone = true
                break
            }
            try await Task.sleep(for: .milliseconds(20))
        }
        #expect(gone)
    }

    @Test func theTimeoutMessageRoundsUpToWholeSeconds() async throws {
        let folder = try TempFolder()
        let command = try folder.write("friday", "#!/bin/sh\nexec /bin/sleep 30\n", mode: 0o755)
        var message: String?
        do {
            _ = try await EngineStarter.runProcess(command, [], [:], .milliseconds(1100))
        } catch let error as EngineStartError {
            message = error.message
        }
        #expect(message?.contains("within 2 s") == true)
    }

    @Test(.timeLimit(.minutes(1))) func aChildThatIgnoresTerminateIsKilled() async throws {
        let folder = try TempFolder()
        let script = "#!/bin/sh\ntrap '' TERM\nwhile :; do /bin/sleep 1; done\n"
        let command = try folder.write("stubborn", script, mode: 0o755)
        let started = ContinuousClock.now
        var message: String?
        do {
            _ = try await EngineStarter.runProcess(command, [], [:], .milliseconds(500))
        } catch let error as EngineStartError {
            message = error.message
        }
        #expect(message?.contains("did not start within") == true)
        #expect(ContinuousClock.now - started < .seconds(15))
    }

    @Test func aFastExitBeforeTheLimitIsNotATimeout() async throws {
        let folder = try TempFolder()
        let command = try folder.write("friday", "#!/bin/sh\nexit 0\n", mode: 0o755)
        let result = try await EngineStarter.runProcess(command, [], [:], .seconds(30))
        #expect(result.status == 0)
        #expect(result.stderr.isEmpty)
    }
}
