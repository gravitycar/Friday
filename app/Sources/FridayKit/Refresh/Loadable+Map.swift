import Foundation

extension Loadable {
    public func map<T: Sendable>(_ transform: (Value) -> T) -> Loadable<T> {
        switch self {
        case .loading: return .loading
        case .unreachable: return .unreachable
        case .failed(let message): return .failed(message)
        case .loaded(let value): return .loaded(transform(value))
        }
    }
}
