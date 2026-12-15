import Foundation

public enum EngineClientError: Error, Equatable, Sendable {
    case unreachable(socketPath: String, reason: String)
    case api(ApiError)
    case protocolViolation(String)
    case configuration(String)
}

public struct EngineClient: Sendable {
    private let transport: any EngineTransport
    private let socketPath: String
    private let makeRid: @Sendable () -> String

    public init(
        transport: any EngineTransport,
        socketPath: String,
        makeRid: @escaping @Sendable () -> String = { UUID().uuidString }
    ) {
        self.transport = transport
        self.socketPath = socketPath
        self.makeRid = makeRid
    }

    public static func live() -> EngineClient {
        do {
            let path = try EnginePaths.socketPath()
            return EngineClient(transport: UnixSocketTransport(path: path), socketPath: path)
        } catch {
            return EngineClient(transport: FailedConfiguration(reason: "\(error)"), socketPath: "")
        }
    }

    public func call<P, R>(_ method: EngineMethod<P, R>, _ params: P) async throws -> R {
        let rid = makeRid()
        let request: Data
        do {
            request = try ContractCoding.encoder().encode(
                RequestEnvelope(v: 1, rid: rid, method: method.name, params: params))
        } catch {
            throw EngineClientError.protocolViolation("\(method.name): could not encode the request: \(error)")
        }
        guard request.count <= UnixSocketTransport.maxMessageBytes else {
            throw EngineClientError.protocolViolation("\(method.name): request too large")
        }

        let response: Data
        do {
            response = try await transport.roundTrip(request, timeout: method.timeout)
        } catch let error as TransportError {
            switch error {
            case .unreachable(let reason):
                throw EngineClientError.unreachable(socketPath: socketPath, reason: reason)
            case .closedBeforeResponse:
                throw EngineClientError.unreachable(socketPath: socketPath, reason: "the engine closed the connection")
            case .tooLarge:
                throw EngineClientError.protocolViolation("\(method.name): answer over the size limit")
            case .extraData:
                throw EngineClientError.protocolViolation("\(method.name): more than one line in the answer")
            }
        }

        let decoder = ContractCoding.decoder()
        do {
            let head = try decoder.decode(ResponseHead.self, from: response)
            guard head.v == 1 else {
                throw EngineClientError.protocolViolation("engine answered with version \(head.v)")
            }
            if head.ok {
                guard head.rid == rid else {
                    throw EngineClientError.protocolViolation("\(method.name): the answer belongs to another request")
                }
                return try decoder.decode(SuccessBody<R>.self, from: response).result
            }
            if let answered = head.rid, answered != rid {
                throw EngineClientError.protocolViolation("\(method.name): the answer belongs to another request")
            }
            throw EngineClientError.api(try decoder.decode(FailureBody.self, from: response).error)
        } catch let error as DecodingError {
            throw EngineClientError.protocolViolation("\(method.name): \(describe(error))")
        }
    }

    private func describe(_ error: DecodingError) -> String {
        let context: DecodingError.Context
        switch error {
        case .typeMismatch(_, let c), .valueNotFound(_, let c), .keyNotFound(_, let c), .dataCorrupted(let c):
            context = c
        @unknown default:
            return "\(error)"
        }
        var path = context.codingPath.map { $0.intValue.map(String.init) ?? $0.stringValue }
        if case .keyNotFound(let key, _) = error { path.append(key.stringValue) }
        return "\(path.joined(separator: ".")): \(context.debugDescription)"
    }
}

private struct FailedConfiguration: EngineTransport {
    let reason: String

    func roundTrip(_ line: Data, timeout: Duration) async throws -> Data {
        throw EngineClientError.configuration(reason)
    }
}
