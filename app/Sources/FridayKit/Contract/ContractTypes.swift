import Foundation

public enum JobKey: String, Codable, Sendable, CaseIterable {
    case reviews
    case mrComments = "mr-comments"
    case pipelines
    case rebases
    case adHoc = "ad-hoc"
}

public enum TaskStatus: String, Codable, Sendable, CaseIterable {
    case new
    case inProgress = "in progress"
    case needsFeedback = "needs feedback"
    case doneAuto = "done-auto"
    case done
    case cancelled
}

public enum CreatedBy: String, Codable, Sendable, CaseIterable {
    case job, mike, agent
}

public enum Host: String, Codable, Sendable, CaseIterable {
    case mac, bartleby
}

public enum ItemAction: String, Codable, Sendable, CaseIterable {
    case done, dismiss, approve, open, resume
}

public enum OutwardAction: String, Codable, Sendable, CaseIterable {
    case replyToThread = "reply_to_thread"
    case resolveThread = "resolve_thread"
    case awardEmoji = "award_emoji"
    case postReviewNote = "post_review_note"
    case postMrComment = "post_mr_comment"
    case retryJob = "retry_job"
    case rebaseMr = "rebase_mr"
    case pushBranch = "push_branch"
    case forcePushBranch = "force_push_branch"
}

public enum ActionResult: String, Codable, Sendable, CaseIterable {
    case done, would, refused
}

public enum JobMode: String, Codable, Sendable, CaseIterable {
    case dryRun = "dry-run"
    case live
}

public enum JobField: String, Codable, Sendable, CaseIterable {
    case enabled, mode, schedule, timezone, model
    case budgetUsd = "budget_usd"
}

public enum EngineState: String, Codable, Sendable, CaseIterable {
    case running, paused, stopped
    case pausedUsage = "paused_usage"
}

public enum EngineControl: String, Codable, Sendable, CaseIterable {
    case pause, resume, stop
}

public enum ErrorCode: String, Codable, Sendable, CaseIterable {
    case badRequest = "bad_request"
    case unsupportedVersion = "unsupported_version"
    case unknownMethod = "unknown_method"
    case notFound = "not_found"
    case notAllowed = "not_allowed"
    case invalidValue = "invalid_value"
    case engineError = "engine_error"
}

public struct TaskRow: Codable, Sendable, Equatable {
    public let handle: TaskHandle
    public let name: String
    public let job: JobKey
    public let jobName: String
    public let ref: String
    public let refUrl: String?
    public let status: TaskStatus
    public let createdBy: CreatedBy
    public let awaitingApproval: Bool
    public let updatedAt: Timestamp
    public let notesFirstLine: String
    public let actions: [ItemAction]
}

public struct TaskLink: Codable, Sendable, Equatable {
    public let handle: TaskHandle
    public let name: String
    public let status: TaskStatus
}

public struct RunSummary: Codable, Sendable, Equatable {
    public let host: Host
    public let startedAt: Timestamp
    public let endedAt: Timestamp?
    public let costUsd: Double?
    public let outcome: String?
    public let jobCommit: String?
    public let jobFolderDirty: Bool?
}

public struct ActionRecord: Codable, Sendable, Equatable {
    public let at: Timestamp
    public let action: OutwardAction
    public let target: String
    public let result: ActionResult
    public let reason: String?
    public let detail: String?
    public let runStartedAt: Timestamp?
}

public struct TaskDetail: Codable, Sendable, Equatable {
    public let task: TaskRow
    public let description: String
    public let notes: String
    public let costUsd: Double
    public let createdAt: Timestamp
    public let closedAt: Timestamp?
    public let parent: TaskLink?
    public let children: [TaskLink]
    public let runs: [RunSummary]
    public let outwardActions: [ActionRecord]
}

public struct ResumeCommand: Codable, Sendable, Equatable {
    public let host: Host
    public let command: String
}

public struct HostCounts: Codable, Sendable, Equatable {
    public let mac: Int
    public let bartleby: Int
}

public struct EngineStatus: Codable, Sendable, Equatable {
    public let apiVersion: Int
    public let engineVersion: String
    public let state: EngineState
    public let usagePausedUntil: Timestamp?
    public let controls: [EngineControl]
    public let needsMeCount: Int
    public let running: HostCounts
}

public struct JobFields: Codable, Sendable, Equatable {
    public let enabled: Bool?
    public let mode: JobMode
    public let schedule: String?
    public let timezone: String?
    public let model: String
    public let budgetUsd: Double
}

public struct JobProblem: Codable, Sendable, Equatable {
    public let file: String
    public let field: String?
    public let line: Int?
    public let message: String
    public let usingLastGood: Bool
}

public struct JobView: Codable, Sendable, Equatable {
    public let key: JobKey
    public let name: String
    public let jobFile: String
    public let folder: String
    public let settings: JobFields?
    public let editableFields: [JobField]
    public let nextRuns: [Timestamp]
    public let problem: JobProblem?
}

public struct RepoView: Codable, Sendable, Equatable {
    public let project: String
    public let defaultBranch: String
    public let testOnly: Bool
}

public struct RunLimits: Codable, Sendable, Equatable {
    public let mac: Int
}

public struct EngineSettings: Codable, Sendable, Equatable {
    public let runLimits: RunLimits
    public let checkoutPath: String
    public let repos: [RepoView]
}

public struct TaskList: Codable, Sendable, Equatable {
    public let items: [TaskRow]
}

public struct HandledList: Codable, Sendable, Equatable {
    public let from: Timestamp
    public let to: Timestamp
    public let search: String?
    public let items: [TaskRow]
}

public struct JobList: Codable, Sendable, Equatable {
    public let jobs: [JobView]
}

public struct NextRuns: Codable, Sendable, Equatable {
    public let nextRuns: [Timestamp]
}

public struct EmptyParams: Codable, Sendable, Equatable {
    public init() {}
}

public struct TaskRef: Codable, Sendable, Equatable {
    public let task: TaskHandle
    public init(task: TaskHandle) { self.task = task }
}

public struct HandledQuery: Codable, Sendable, Equatable {
    public let from: Timestamp?
    public let to: Timestamp?
    public let search: String?

    public init(from: Timestamp? = nil, to: Timestamp? = nil, search: String? = nil) {
        self.from = from
        self.to = to
        self.search = search
    }
}
