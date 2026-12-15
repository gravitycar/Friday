import Foundation
import Testing

@testable import FridayKit

// Starts the real built engine (engine/dist) on a temp FRIDAY_ROOT and a temp socket, then calls every one of the
// app's 16 methods through EngineClient. The engine is started through the test host in engine/dist/test/support,
// which runs the same dist/src/engine.js as dist/src/main.js, with an in-memory token store and no GitLab, git
// remote or Bartleby (it reads and writes nothing outside the temp root).
//
// Spec acceptance tests supported: 04 AT-1 tab contents (needs-me and handled lists), 04 AT-3 item actions
// (done, dismiss, approve), 04 AT-5 engine controls (pause, resume, stop), 04 AT-7 settings (job and engine
// settings through the engine), 04 AT-2 resume command (the command the app opens in Terminal).
// names only (no numeric task id in any reply the app decodes).

private struct BuiltEngine {
    let node: String
    let host: String

    static func locate() -> BuiltEngine? {
        let root = RepoPaths.repoRoot.appendingPathComponent("engine/dist")
        let host = root.appendingPathComponent("test/support/engine-host.js").path
        let main = root.appendingPathComponent("src/main.js").path
        let manager = FileManager.default
        guard manager.fileExists(atPath: host), manager.fileExists(atPath: main) else { return nil }
        let candidates =
            (ProcessInfo.processInfo.environment["PATH"] ?? "").split(separator: ":").map(String.init) + [
                "/opt/homebrew/bin", "/usr/local/bin",
            ]
        for dir in candidates where manager.isExecutableFile(atPath: "\(dir)/node") {
            if let real = realNodePath(shim: "\(dir)/node") {
                return BuiltEngine(node: real, host: host)
            }
        }
        return nil
    }

    private static func realNodePath(shim: String) -> String? {
        let probe = Process()
        probe.executableURL = URL(fileURLWithPath: shim)
        probe.arguments = ["-p", "process.execPath"]
        let pipe = Pipe()
        probe.standardOutput = pipe
        probe.standardError = FileHandle.nullDevice
        guard (try? probe.run()) != nil else { return nil }
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        probe.waitUntilExit()
        let path = String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        guard probe.terminationStatus == 0, FileManager.default.isExecutableFile(atPath: path) else { return nil }
        return path
    }

    static let available: Bool = locate() != nil
}

private final class RunningEngine: @unchecked Sendable {
    let root: String
    let socketPath: String
    private let process = Process()
    private let lock = NSLock()
    private var output = ""

    init(built: BuiltEngine) throws {
        root = "/tmp/friday-swift-\(UUID().uuidString.prefix(8).lowercased())"
        socketPath = "\(root)/app-support/engine.sock"
        try FileManager.default.createDirectory(atPath: "\(root)/home", withIntermediateDirectories: true)
        process.executableURL = URL(fileURLWithPath: built.node)
        process.arguments = [built.host]
        process.currentDirectoryURL = URL(fileURLWithPath: root)
        process.environment = [
            "PATH": "/usr/bin:/bin",
            "HOME": "\(root)/home",
            "TMPDIR": "\(root)/home",
            "FRIDAY_ROOT": root,
            "IT_SEED": "1",
        ]
        let pipe = Pipe()
        process.standardOutput = pipe
        process.standardError = pipe
        pipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            guard !data.isEmpty, let self else { return }
            self.lock.lock()
            self.output += String(decoding: data, as: UTF8.self)
            self.lock.unlock()
        }
        try process.run()
    }

    var transcript: String {
        lock.lock()
        defer { lock.unlock() }
        return output
    }

    func waitUntilReady() async throws {
        for _ in 0..<600 {
            if transcript.contains("READY ") { return }
            if !process.isRunning { break }
            try await Task.sleep(for: .milliseconds(50))
        }
        throw EngineStartFailure(transcript: transcript)
    }

    func shutDown() {
        if process.isRunning {
            process.terminate()
            let deadline = Date().addingTimeInterval(15)
            while process.isRunning && Date() < deadline { Thread.sleep(forTimeInterval: 0.05) }
            if process.isRunning { kill(process.processIdentifier, SIGKILL) }
        }
        try? FileManager.default.removeItem(atPath: root)
    }
}

private struct EngineStartFailure: Error, CustomStringConvertible {
    let transcript: String
    var description: String { "The engine did not become ready:\n\(transcript)" }
}

@Suite(.serialized) struct EngineIntegrationTests {
    @Test(
        .enabled(
            if: BuiltEngine.available,
            "The built engine is missing or node is not on PATH. Run npm run build in engine/ first; this test never builds it."
        )
    )
    func everyAppMethodDecodesAgainstTheRealEngine() async throws {
        let built = try #require(BuiltEngine.locate())
        let engine = try RunningEngine(built: built)
        defer { engine.shutDown() }
        try await engine.waitUntilReady()

        let client = EngineClient(
            transport: UnixSocketTransport(path: engine.socketPath), socketPath: engine.socketPath)
        let called = CalledMethods()

        func call<P: Codable & Sendable, R: Codable & Sendable>(_ method: EngineMethod<P, R>, _ params: P)
            async throws -> R
        {
            called.record(method.name)
            return try await client.call(method, params)
        }

        let status = try await call(Api.engineStatus, EmptyParams())
        #expect(status.apiVersion == 1)
        #expect(status.state == .running)
        #expect(status.controls.contains(.pause))

        let needs = try await call(Api.tasksNeedsMe, EmptyParams())
        #expect(needs.items.count == 3)
        let question = try #require(needs.items.first { $0.name.contains("seeded question") })
        let dismissal = try #require(needs.items.first { $0.name.contains("seeded dismissal") })
        let proposal = try #require(needs.items.first { $0.name.contains("seeded agent proposal") })
        #expect(question.status == .needsFeedback)
        #expect(question.actions.contains(.resume))
        #expect(proposal.awaitingApproval)
        #expect(proposal.actions.contains(.approve))

        let handled = try await call(Api.tasksHandled, HandledQuery())
        #expect(handled.items.count == 1)
        #expect(handled.items.first?.status == .doneAuto)
        #expect(handled.items.first?.name.contains("seeded finished work") == true)

        let detail = try await call(Api.tasksGet, TaskRef(task: question.handle))
        #expect(detail.task.handle == question.handle)
        #expect(detail.notes.contains("Which of the two approaches"))

        let resume = try await call(Api.tasksResumeCommand, TaskRef(task: question.handle))
        #expect(resume.host == .mac)
        #expect(resume.command.contains("claude --resume 'sess-seeded-1'"))

        let jobs = try await call(Api.jobsList, EmptyParams())
        #expect(Set(jobs.jobs.map(\.key)) == Set(JobKey.allCases))
        #expect(jobs.jobs.allSatisfy { $0.settings?.mode == .dryRun })

        let next = try await call(Api.jobsCheckField, .schedule(.reviews, "0 9 * * 1-5"))
        #expect(next.nextRuns.count <= 3)
        let changed = try await call(Api.jobsSetField, .budgetUsd(.reviews, 6))
        #expect(changed.key == .reviews)
        #expect(changed.settings?.budgetUsd == 6)
        let relisted = try await call(Api.jobsList, EmptyParams())
        #expect(relisted.jobs.first { $0.key == .reviews }?.settings?.budgetUsd == 6)

        let settings = try await call(Api.settingsGet, EmptyParams())
        #expect(settings.runLimits.mac == 2)
        let raised = try await call(Api.settingsSet, .runLimitMac(3))
        #expect(raised.runLimits.mac == 3)

        let done = try await call(Api.tasksDone, TaskRef(task: question.handle))
        #expect(done.status == .done)
        let dismissed = try await call(Api.tasksDismiss, TaskRef(task: dismissal.handle))
        #expect(dismissed.status == .cancelled)
        let approved = try await call(Api.tasksApprove, TaskRef(task: proposal.handle))
        #expect(!approved.awaitingApproval)

        let after = try await call(Api.tasksNeedsMe, EmptyParams())
        #expect(!after.items.contains { $0.handle == question.handle || $0.handle == dismissal.handle })

        let paused = try await call(Api.enginePause, EmptyParams())
        #expect(paused.state == .paused)
        #expect(paused.controls.contains(.resume))
        let resumed = try await call(Api.engineResume, EmptyParams())
        #expect(resumed.state == .running)
        let stopped = try await call(Api.engineStop, EmptyParams())
        #expect(stopped.state == .stopped)
        let again = try await call(Api.engineResume, EmptyParams())
        #expect(again.state == .running)

        #expect(called.names == Set(Api.all.map(\.name)))
        #expect(called.names.count == 16)
    }

    @Test(
        .enabled(
            if: BuiltEngine.available,
            "The built engine is missing or node is not on PATH. Run npm run build in engine/ first; this test never builds it."
        )
    )
    func anOffContractRequestIsAnApiErrorNotACrash() async throws {
        let built = try #require(BuiltEngine.locate())
        let engine = try RunningEngine(built: built)
        defer { engine.shutDown() }
        try await engine.waitUntilReady()
        let client = EngineClient(
            transport: UnixSocketTransport(path: engine.socketPath), socketPath: engine.socketPath)
        let unknown = try TaskHandle("tk_aaaaaaaaaaaaaaaa")
        do {
            _ = try await client.call(Api.tasksGet, TaskRef(task: unknown))
            Issue.record("expected the engine to refuse an unknown task")
        } catch let error as EngineClientError {
            guard case .api = error else {
                Issue.record("wrong error \(error)")
                return
            }
        }
        let status = try await client.call(Api.engineStatus, EmptyParams())
        #expect(status.state == .running)
    }
}

private final class CalledMethods: @unchecked Sendable {
    private let lock = NSLock()
    private var seen = Set<String>()

    func record(_ name: String) {
        lock.lock()
        seen.insert(name)
        lock.unlock()
    }

    var names: Set<String> {
        lock.lock()
        defer { lock.unlock() }
        return seen
    }
}
