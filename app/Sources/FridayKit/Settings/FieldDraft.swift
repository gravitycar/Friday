import Foundation

public struct JobFieldKey: Hashable, Sendable {
    public let job: JobKey
    public let field: JobField

    public init(job: JobKey, field: JobField) {
        self.job = job
        self.field = field
    }
}

public enum EngineSettingField: String, CaseIterable, Sendable {
    case runLimitMac
    case checkoutPath
}

public enum DraftState: Equatable, Sendable {
    case editing
    case checking
    case accepted(nextRuns: [Timestamp])
    case refused(String)
    case saving
}

public struct FieldDraft: Equatable, Sendable {
    public internal(set) var text: String
    public internal(set) var state: DraftState
    var generation: Int
}
