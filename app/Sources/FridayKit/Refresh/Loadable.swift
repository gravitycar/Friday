import Foundation

public enum Loadable<Value: Sendable>: Sendable {
    case loading
    case unreachable
    case failed(String)
    case loaded(Value)

    public static func capture(_ body: @Sendable () async throws -> Value) async -> Loadable<Value> {
        do {
            return .loaded(try await body())
        } catch is CancellationError {
            return .loading
        } catch let error as EngineClientError {
            switch error {
            case .unreachable: return .unreachable
            case .api(let apiError): return .failed(apiError.message)
            case .protocolViolation(let message):
                return .failed("Friday could not read the engine's answer: \(message)")
            case .configuration(let message): return .failed(message)
            }
        } catch {
            return .failed(String(describing: error))
        }
    }
}

extension Loadable: Equatable where Value: Equatable {}
