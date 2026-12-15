import Foundation
import Testing

@testable import FridayKit

@Suite struct TerminalLauncherTests {
    private typealias Outcome = (status: Int32, stderr: String)

    private func launcher(
        _ calls: Recorder<[String]>, executables: Recorder<String>? = nil, outcome: Outcome = (0, "")
    ) -> TerminalLauncher {
        TerminalLauncher(runner: { executable, arguments in
            await calls.add(arguments)
            await executables?.add(executable.path)
            return outcome
        })
    }

    @Test func buildsTheTwoStatements() throws {
        let arguments = try TerminalLauncher.arguments(for: "cd '/a b' && claude --resume 'x'")
        #expect(
            arguments == [
                "-e", "tell application \"Terminal\" to do script \"cd '/a b' && claude --resume 'x'\"",
                "-e", "tell application \"Terminal\" to activate",
            ])
    }

    @Test func escapesBackslashesAndQuotes() throws {
        #expect(appleScriptLiteral(#"echo "a\b""#) == #""echo \"a\\b\"""#)
        let arguments = try TerminalLauncher.arguments(for: #"echo "a\b""#)
        #expect(arguments[1] == #"tell application "Terminal" to do script "echo \"a\\b\"""#)
    }

    @Test func backslashIsEscapedBeforeTheQuote() {
        #expect(appleScriptLiteral(#"\""#) == #""\\\"""#)
        #expect(appleScriptLiteral("plain") == "\"plain\"")
    }

    @Test func fixtureCommandsRoundTripThroughTheLiteral() throws {
        for file in ["tasks.resumeCommand/mac.json", "tasks.resumeCommand/bartleby.json"] {
            let result = try DetailFixtures.resultText(file)
            let command = try ContractCoding.decoder().decode(ResumeCommand.self, from: Data(result.utf8)).command
            let literal = appleScriptLiteral(command)
            #expect(literal.hasPrefix("\"") && literal.hasSuffix("\""))
            let inner = String(literal.dropFirst().dropLast())
            let undone = inner.replacingOccurrences(of: "\\\"", with: "\"").replacingOccurrences(
                of: "\\\\", with: "\\")
            #expect(undone == command)
            var previous: Character?
            for character in inner {
                if character == "\"" { #expect(previous == "\\", "unescaped quote in \(file)") }
                previous = character == "\\" && previous == "\\" ? nil : character
            }
        }
    }

    @Test(arguments: ["a\nb", "a\rb", "a\r\nb", "a\0b", ""])
    func refusesUnsafeCommands(command: String) async {
        let calls = Recorder<[String]>()
        await #expect(throws: TerminalError.self) {
            try await launcher(calls).open(command)
        }
        #expect(await calls.items.isEmpty)
        #expect(throws: TerminalError("The engine's resume command is not a single line.")) {
            try TerminalLauncher.arguments(for: command)
        }
    }

    @Test func runsOsascriptWithTheBuiltArguments() async throws {
        let calls = Recorder<[String]>()
        let executables = Recorder<String>()
        try await launcher(calls, executables: executables).open("echo hi")
        #expect(await executables.items == ["/usr/bin/osascript"])
        #expect(await calls.items == [try TerminalLauncher.arguments(for: "echo hi")])
    }

    @Test func failureCarriesTheErrorText() async {
        let calls = Recorder<[String]>()
        let failing = launcher(calls, outcome: (1, "execution error: x (-1600)\n"))
        await #expect(throws: TerminalError("Terminal did not open: execution error: x (-1600)")) {
            try await failing.open("echo hi")
        }
    }

    @Test func automationDeniedGetsTheSettingsHint() async {
        let calls = Recorder<[String]>()
        let denied = launcher(
            calls, outcome: (1, "execution error: Not authorized to send Apple events to Terminal. (-1743)"))
        await #expect(
            throws: TerminalError(
                "Friday is not allowed to control Terminal. Allow it in System Settings, Privacy & Security, Automation."
            )
        ) {
            try await denied.open("echo hi")
        }
    }

    @Test func runnerStartFailureIsPassedOn() async {
        let broken = TerminalLauncher(runner: { _, _ in throw TerminalError("Friday could not start osascript: gone") })
        await #expect(throws: TerminalError("Friday could not start osascript: gone")) {
            try await broken.open("echo hi")
        }
    }

    @Test func defaultRunnerReportsAMissingExecutableWithoutRunningOsascript() async {
        await #expect(throws: TerminalError.self) {
            _ = try await TerminalLauncher.runProcess(URL(fileURLWithPath: "/nonexistent/friday-test-binary"), [])
        }
    }
}
