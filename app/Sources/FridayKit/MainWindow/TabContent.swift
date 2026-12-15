import Foundation

public enum TabContent: Equatable, Sendable {
    case progress
    case engineNotRunning
    case failure(message: String)
    case empty(message: String)
    case rows([TaskRow])

    public static func make(_ state: Loadable<[TaskRow]>, tab: MainTab) -> TabContent {
        switch state {
        case .loading: return .progress
        case .unreachable: return .engineNotRunning
        case .failed(let message): return .failure(message: message)
        case .loaded(let rows): return rows.isEmpty ? .empty(message: tab.emptyMessage) : .rows(rows)
        }
    }
}
