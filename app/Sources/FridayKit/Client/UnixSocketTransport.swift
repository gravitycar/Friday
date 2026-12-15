import Foundation
import Network
import os

public protocol EngineTransport: Sendable {
    func roundTrip(_ line: Data, timeout: Duration) async throws -> Data
}

public enum TransportError: Error, Equatable, Sendable {
    case unreachable(String)
    case closedBeforeResponse
    case tooLarge
    case extraData
}

public struct UnixSocketTransport: EngineTransport {
    public static let maxMessageBytes = 4 * 1024 * 1024

    public let path: String

    public init(path: String) {
        self.path = path
    }

    public func roundTrip(_ line: Data, timeout: Duration) async throws -> Data {
        let exchange = Exchange(path: path)
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                exchange.begin(line: line, timeout: timeout, continuation: continuation)
            }
        } onCancel: {
            exchange.finish(.failure(CancellationError()))
        }
    }
}

private final class Exchange: @unchecked Sendable {
    private struct State {
        var continuation: CheckedContinuation<Data, any Error>?
        var result: Result<Data, any Error>?
    }

    private let connection: NWConnection
    private let queue = DispatchQueue(label: "friday.engine.exchange")
    private let state = OSAllocatedUnfairLock(initialState: State())
    private var buffer = Data()

    init(path: String) {
        connection = NWConnection(to: .unix(path: path), using: .tcp)
    }

    func begin(line: Data, timeout: Duration, continuation: CheckedContinuation<Data, any Error>) {
        let early: Result<Data, any Error>? = state.withLock { state in
            if let result = state.result { return result }
            state.continuation = continuation
            return nil
        }
        if let early {
            continuation.resume(with: early)
            return
        }

        connection.stateUpdateHandler = { [self] newState in
            switch newState {
            case .ready:
                var message = line
                message.append(0x0A)
                connection.send(
                    content: message,
                    completion: .contentProcessed { [self] error in
                        if let error {
                            finish(.failure(TransportError.unreachable(error.localizedDescription)))
                        }
                    })
                receive()
            case .waiting(let error), .failed(let error):
                finish(.failure(TransportError.unreachable(error.localizedDescription)))
            default:
                break
            }
        }
        connection.start(queue: queue)

        let components = timeout.components
        let milliseconds = Int(components.seconds) * 1000 + Int(components.attoseconds / 1_000_000_000_000_000)
        queue.asyncAfter(deadline: .now() + .milliseconds(milliseconds)) { [self] in
            let seconds = Double(milliseconds) / 1000
            finish(.failure(TransportError.unreachable("no answer within \(seconds) s")))
        }
    }

    func finish(_ result: Result<Data, any Error>) {
        let continuation: CheckedContinuation<Data, any Error>? = state.withLock { state in
            if state.result != nil { return nil }
            state.result = result
            let taken = state.continuation
            state.continuation = nil
            return taken
        }
        connection.cancel()
        continuation?.resume(with: result)
    }

    private func receive() {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [self] data, _, isComplete, error in
            if let data {
                let start = buffer.count
                buffer.append(data)
                if let found = data.firstIndex(of: 0x0A) {
                    let newline = start + data.distance(from: data.startIndex, to: found)
                    if newline + 1 != buffer.count {
                        finish(.failure(TransportError.extraData))
                    } else {
                        finish(.success(Data(buffer.prefix(newline))))
                    }
                    return
                }
            }
            if buffer.count > UnixSocketTransport.maxMessageBytes {
                finish(.failure(TransportError.tooLarge))
                return
            }
            if isComplete || error != nil {
                finish(.failure(TransportError.closedBeforeResponse))
                return
            }
            receive()
        }
    }
}
