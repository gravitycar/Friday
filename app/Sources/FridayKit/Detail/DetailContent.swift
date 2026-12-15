import Foundation

public enum DetailContent: Equatable, Sendable {
    case nothingSelected
    case progress
    case engineNotRunning
    case failure(message: String)
    case detail(TaskDetailDisplay)

    public static func make(handle: TaskHandle?, state: Loadable<TaskDetail>) -> DetailContent {
        guard handle != nil else { return .nothingSelected }
        switch state {
        case .loading: return .progress
        case .unreachable: return .engineNotRunning
        case .failed(let message): return .failure(message: message)
        case .loaded(let detail): return .detail(TaskDetailDisplay(detail))
        }
    }
}
