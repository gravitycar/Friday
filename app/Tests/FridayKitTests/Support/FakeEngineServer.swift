import Foundation

enum FakeReply: Sendable {
    case line(String)
    case raw([Data], gap: Duration)
    case silent
    case close
}

enum FakeServerError: Error {
    case pathTooLong(String)
    case system(String)
}

final class FakeEngineServer: @unchecked Sendable {
    let path: String

    private let listener: Int32
    private let reply: @Sendable (String) -> FakeReply
    private let lock = NSLock()
    private var stopped = false
    private var recorded: [String] = []
    private var open = 0

    init(path: String? = nil, reply: @escaping @Sendable (String) -> FakeReply) throws {
        let chosen = path ?? Self.makePath()
        guard chosen.utf8.count <= 103 else { throw FakeServerError.pathTooLong(chosen) }
        self.path = chosen
        self.reply = reply
        unlink(chosen)
        listener = socket(AF_UNIX, SOCK_STREAM, 0)
        guard listener >= 0 else { throw FakeServerError.system("socket") }
        var address = Self.address(chosen)
        let bound = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                bind(listener, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        guard bound == 0, listen(listener, 16) == 0 else { throw FakeServerError.system("bind or listen") }
        Thread.detachNewThread { [self] in acceptLoop() }
    }

    var requests: [String] { lock.withLock { recorded } }
    var openConnections: Int { lock.withLock { open } }

    func stop(removeFile: Bool = true) {
        let already = lock.withLock {
            let value = stopped
            stopped = true
            return value
        }
        if already { return }
        Thread.sleep(forTimeInterval: 0.15)
        close(listener)
        if removeFile { unlink(path) }
    }

    deinit { stop() }

    static func makePath() -> String {
        let name = String(UUID().uuidString.prefix(8))
        return FileManager.default.temporaryDirectory.appendingPathComponent("fe-\(name).sock").path
    }

    private static func address(_ path: String) -> sockaddr_un {
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        let bytes = Array(path.utf8)
        withUnsafeMutableBytes(of: &address.sun_path) { buffer in
            for (index, byte) in bytes.enumerated() { buffer[index] = byte }
            buffer[bytes.count] = 0
        }
        return address
    }

    private var isStopped: Bool { lock.withLock { stopped } }

    private func acceptLoop() {
        while !isStopped {
            var descriptor = pollfd(fd: listener, events: Int16(POLLIN), revents: 0)
            let ready = poll(&descriptor, 1, 100)
            if ready <= 0 { continue }
            let connection = accept(listener, nil, nil)
            if connection < 0 { continue }
            var one: Int32 = 1
            setsockopt(connection, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
            lock.withLock { open += 1 }
            Thread.detachNewThread { [self] in serve(connection) }
        }
    }

    private func serve(_ connection: Int32) {
        defer {
            close(connection)
            lock.withLock { open -= 1 }
        }
        var data = Data()
        var chunk = [UInt8](repeating: 0, count: 65_536)
        while !data.contains(0x0A) {
            let count = read(connection, &chunk, chunk.count)
            if count <= 0 { return }
            data.append(contentsOf: chunk[0..<count])
        }
        let line = String(decoding: data.prefix(upTo: data.firstIndex(of: 0x0A)!), as: UTF8.self)
        lock.withLock { recorded.append(line) }
        switch reply(line) {
        case .line(let text):
            write(connection, Data((text + "\n").utf8))
        case .raw(let pieces, let gap):
            for (index, piece) in pieces.enumerated() {
                if index > 0 {
                    Thread.sleep(
                        forTimeInterval: Double(gap.components.attoseconds) / 1e18 + Double(gap.components.seconds))
                }
                write(connection, piece)
            }
        case .silent:
            break
        case .close:
            return
        }
        while read(connection, &chunk, chunk.count) > 0 {}
    }

    private func write(_ connection: Int32, _ data: Data) {
        data.withUnsafeBytes { buffer in
            var offset = 0
            while offset < buffer.count {
                let written = Darwin.write(connection, buffer.baseAddress! + offset, buffer.count - offset)
                if written <= 0 { return }
                offset += written
            }
        }
    }

    static func fixtureReplay(_ fixtures: [ContractFixture]) -> @Sendable (String) -> FakeReply {
        let usable = fixtures.filter { $0.request != nil }
        return { line in
            guard let request = try? JSONValue.parse(line), let method = request["method"], let rid = request["rid"]
            else {
                return .line(Self.engineError("unreadable request"))
            }
            let params = request["params"]?.strippingNulls()
            for fixture in usable
            where fixture.request?["method"] == method && fixture.params?.strippingNulls() == params {
                guard case .object(var response) = fixture.response else { continue }
                response["rid"] = rid
                return .line((try? JSONValue.object(response).data()).map { String(decoding: $0, as: UTF8.self) } ?? "")
            }
            return .line(Self.engineError("no fixture for \(method.stringValue ?? "?")"))
        }
    }

    static func engineError(_ message: String) -> String {
        "{\"v\":1,\"rid\":null,\"ok\":false,\"error\":{\"code\":\"engine_error\",\"message\":\"\(message)\",\"field\":null}}"
    }
}
