import Foundation
import Testing

@testable import FridayKit

private struct ScriptRun {
    let status: Int32
    let output: String
}

private final class Sandbox {
    let root: URL
    let home: URL
    let stubs: URL
    let appDir: URL
    let calls: URL

    init() throws {
        let fm = FileManager.default
        root = fm.temporaryDirectory.appendingPathComponent("ia-\(UUID().uuidString.prefix(8))")
        home = root.appendingPathComponent("home")
        stubs = root.appendingPathComponent("stubs")
        appDir = root.appendingPathComponent("repo/app")
        calls = root.appendingPathComponent("swift-calls.txt")
        for url in [home, stubs, appDir.appendingPathComponent("scripts"), appDir.appendingPathComponent("Resources")] {
            try fm.createDirectory(at: url, withIntermediateDirectories: true)
        }
        try fm.copyItem(
            at: RepoPaths.repoRoot.appendingPathComponent("app/Resources/Info.plist"),
            to: appDir.appendingPathComponent("Resources/Info.plist"))
        let bin = root.appendingPathComponent("bin")
        try fm.createDirectory(at: bin, withIntermediateDirectories: true)
        try fm.copyItem(at: URL(fileURLWithPath: "/usr/bin/true"), to: bin.appendingPathComponent("Friday"))
        let swift = """
            #!/bin/bash
            echo "$@" >> "\(calls.path)"
            if [[ "$*" == *--show-bin-path* ]]; then echo "\(bin.path)"; fi
            exit 0
            """
        let stub = stubs.appendingPathComponent("swift")
        try swift.write(to: stub, atomically: true, encoding: .utf8)
        try fm.setAttributes([.posixPermissions: 0o755], ofItemAtPath: stub.path)
        try run("/usr/bin/git", ["init", "-q"], in: root.appendingPathComponent("repo"))
        try run(
            "/usr/bin/git",
            ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "x"],
            in: root.appendingPathComponent("repo"))
    }

    deinit { try? FileManager.default.removeItem(at: root) }

    func installScript(refusingRootCheckDisabled: Bool = false) throws -> URL {
        var text = try String(
            contentsOf: RepoPaths.repoRoot.appendingPathComponent("app/scripts/install-app.sh"), encoding: .utf8)
        if refusingRootCheckDisabled {
            text = text.replacingOccurrences(of: "$EUID -eq 0", with: "1 -eq 1")
        }
        let url = appDir.appendingPathComponent("scripts/install-app.sh")
        try text.write(to: url, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: url.path)
        return url
    }

    @discardableResult
    func run(_ tool: String, _ arguments: [String], in directory: URL? = nil) throws -> ScriptRun {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: tool)
        process.arguments = arguments
        process.currentDirectoryURL = directory
        process.environment = [
            "HOME": home.path, "PATH": "\(stubs.path):/usr/bin:/bin:/usr/sbin:/sbin", "GIT_CONFIG_GLOBAL": "/dev/null",
        ]
        let pipe = Pipe()
        process.standardOutput = pipe
        process.standardError = pipe
        try process.run()
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        return ScriptRun(status: process.terminationStatus, output: String(decoding: data, as: UTF8.self))
    }

    var swiftCalls: String { (try? String(contentsOf: calls, encoding: .utf8)) ?? "" }
}

@Suite struct InstallScriptTests {
    @Test func installsOnlyIntoTheGivenDestination() throws {
        let box = try Sandbox()
        let script = try box.installScript()
        let dest = box.root.appendingPathComponent("dest")
        let result = try box.run("/bin/bash", [script.path, "--dest", dest.path])
        #expect(result.status == 0, "\(result.output)")
        let installed = dest.appendingPathComponent("Friday.app")
        #expect(FileManager.default.fileExists(atPath: installed.appendingPathComponent("Contents/MacOS/Friday").path))
        #expect(try FileManager.default.contentsOfDirectory(atPath: dest.path) == ["Friday.app"])
        #expect(try FileManager.default.contentsOfDirectory(atPath: box.home.path).isEmpty)
        #expect(result.output.contains("Installed \(dest.path)/Friday.app"))
    }

    @Test func installedAppIsSignedAdHocWithTheFixedIdentifier() throws {
        let box = try Sandbox()
        let script = try box.installScript()
        let dest = box.root.appendingPathComponent("dest")
        try box.run("/bin/bash", [script.path, "--dest", dest.path])
        let installed = dest.appendingPathComponent("Friday.app").path
        let info = try box.run("/usr/bin/codesign", ["-dv", installed])
        #expect(info.output.contains("Signature=adhoc"))
        #expect(info.output.contains("Identifier=com.gravitycar.friday"))
        let id = try box.run(
            "/usr/bin/plutil", ["-extract", "CFBundleIdentifier", "raw", "\(installed)/Contents/Info.plist"])
        #expect(id.output.trimmingCharacters(in: .whitespacesAndNewlines) == "com.gravitycar.friday")
        let version = try box.run(
            "/usr/bin/plutil", ["-extract", "CFBundleVersion", "raw", "\(installed)/Contents/Info.plist"])
        #expect(version.output.trimmingCharacters(in: .whitespacesAndNewlines) == "1")
    }

    @Test func noInstallStagesWithoutWritingTheDestination() throws {
        let box = try Sandbox()
        let script = try box.installScript()
        let dest = box.root.appendingPathComponent("dest")
        let result = try box.run("/bin/bash", [script.path, "--dest", dest.path, "--no-install"])
        #expect(result.status == 0, "\(result.output)")
        #expect(!FileManager.default.fileExists(atPath: dest.path))
        #expect(result.output.contains("Staged"))
    }

    @Test func defaultDestinationIsApplicationsUnderHome() throws {
        let box = try Sandbox()
        let script = try box.installScript()
        let result = try box.run("/bin/bash", [script.path])
        #expect(result.status == 0, "\(result.output)")
        #expect(
            FileManager.default.fileExists(
                atPath: box.home.appendingPathComponent("Applications/Friday.app/Contents/Info.plist").path))
    }

    @Test func reinstallReplacesTheOldApp() throws {
        let box = try Sandbox()
        let script = try box.installScript()
        let dest = box.root.appendingPathComponent("dest")
        try box.run("/bin/bash", [script.path, "--dest", dest.path])
        let marker = dest.appendingPathComponent("Friday.app/stale")
        try "x".write(to: marker, atomically: true, encoding: .utf8)
        let again = try box.run("/bin/bash", [script.path, "--dest", dest.path])
        #expect(again.status == 0, "\(again.output)")
        #expect(!FileManager.default.fileExists(atPath: marker.path))
        #expect(try FileManager.default.contentsOfDirectory(atPath: dest.path) == ["Friday.app"])
    }

    private func refusesForeignApp(plist: String?) throws {
        let box = try Sandbox()
        let script = try box.installScript()
        let dest = box.root.appendingPathComponent("dest")
        let foreign = dest.appendingPathComponent("Friday.app/Contents")
        try FileManager.default.createDirectory(at: foreign, withIntermediateDirectories: true)
        let marker = dest.appendingPathComponent("Friday.app/keep")
        try "x".write(to: marker, atomically: true, encoding: .utf8)
        if let plist {
            try plist.write(to: foreign.appendingPathComponent("Info.plist"), atomically: true, encoding: .utf8)
        }
        let result = try box.run("/bin/bash", [script.path, "--dest", dest.path])
        #expect(result.status != 0)
        #expect(result.output.contains("is not Friday"))
        #expect(FileManager.default.fileExists(atPath: marker.path))
        #expect(try FileManager.default.contentsOfDirectory(atPath: dest.path) == ["Friday.app"])
        let left = try FileManager.default.contentsOfDirectory(atPath: foreign.path)
        #expect(left == (plist == nil ? [] : ["Info.plist"]))
    }

    @Test func anotherProductsAppIsLeftInPlace() throws {
        let plist = """
            <?xml version="1.0" encoding="UTF-8"?>
            <plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.example.other</string></dict></plist>
            """
        try refusesForeignApp(plist: plist)
    }

    @Test func anAppWithoutAnInfoPlistIsLeftInPlace() throws {
        try refusesForeignApp(plist: nil)
    }

    @Test func anAppWithAnUnreadableInfoPlistIsLeftInPlace() throws {
        try refusesForeignApp(plist: "not a plist")
    }

    @Test func rootIsRefusedBeforeAnyBuild() throws {
        let box = try Sandbox()
        let script = try box.installScript(refusingRootCheckDisabled: true)
        let dest = box.root.appendingPathComponent("dest")
        let result = try box.run("/bin/bash", [script.path, "--dest", dest.path])
        #expect(result.status == 2)
        #expect(result.output.contains("not with sudo"))
        #expect(box.swiftCalls.isEmpty)
        #expect(!FileManager.default.fileExists(atPath: dest.path))
    }

    @Test func rootCheckRunsBeforeTheBuildInTheRealScript() throws {
        let text = try String(
            contentsOf: RepoPaths.repoRoot.appendingPathComponent("app/scripts/install-app.sh"), encoding: .utf8)
        let guardIndex = try #require(text.range(of: "$EUID -eq 0")).lowerBound
        let buildIndex = try #require(text.range(of: "swift build")).lowerBound
        #expect(guardIndex < buildIndex)
    }

    @Test func unknownOptionAndMissingDestinationValueAreRefused() throws {
        let box = try Sandbox()
        let script = try box.installScript()
        let unknown = try box.run("/bin/bash", [script.path, "--nope"])
        #expect(unknown.status == 2)
        let missing = try box.run("/bin/bash", [script.path, "--dest"])
        #expect(missing.status == 2)
        #expect(box.swiftCalls.isEmpty)
    }
}
