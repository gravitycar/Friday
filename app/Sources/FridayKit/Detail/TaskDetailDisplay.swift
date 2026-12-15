import Foundation

public struct TaskLinkDisplay: Equatable, Sendable {
    public let name: String
    public let status: String

    public init(_ link: TaskLink) {
        name = link.name
        status = DetailText.status(link.status)
    }
}

public struct RunDisplay: Equatable, Sendable {
    public let host: String
    public let started: String
    public let ended: String
    public let cost: String
    public let outcome: String?
    public let jobVersion: String?
}

public struct OutwardActionDisplay: Equatable, Sendable {
    public let at: String
    public let action: String
    public let target: String
    public let result: String
    public let reason: String?
    public let detail: String?
}

public struct TaskDetailDisplay: Equatable, Sendable {
    public let task: TaskRow
    public let row: TaskRowDisplay
    public let status: String
    public let description: String
    public let notes: String
    public let totalCost: String
    public let parent: TaskLinkDisplay?
    public let children: [TaskLinkDisplay]
    public let runs: [RunDisplay]
    public let outwardActions: [OutwardActionDisplay]

    public init(_ detail: TaskDetail, timeZone: TimeZone = .current, locale: Locale = .current) {
        let style = Date.FormatStyle(date: .abbreviated, time: .shortened, locale: locale, timeZone: timeZone)
        func money(_ value: Double) -> String {
            value.formatted(.currency(code: "USD").locale(locale))
        }
        task = detail.task
        row = TaskRowDisplay(detail.task, timeZone: timeZone, locale: locale)
        status = DetailText.status(detail.task.status)
        description = detail.description.isEmpty ? DetailText.noDescription : detail.description
        notes = detail.notes.isEmpty ? DetailText.noNotes : detail.notes
        totalCost = money(detail.costUsd)
        parent = detail.parent.map(TaskLinkDisplay.init)
        children = detail.children.map(TaskLinkDisplay.init)
        runs = detail.runs.map { run in
            var version: String?
            if let commit = run.jobCommit {
                version = String(commit.prefix(8))
                if run.jobFolderDirty == true { version! += " " + DetailText.uncommittedJob }
            }
            return RunDisplay(
                host: DetailText.host(run.host),
                started: run.startedAt.date.formatted(style),
                ended: run.endedAt.map { $0.date.formatted(style) } ?? DetailText.runRunning,
                cost: run.costUsd.map(money) ?? DetailText.costUnknown,
                outcome: run.outcome,
                jobVersion: version)
        }
        outwardActions = detail.outwardActions.map { record in
            OutwardActionDisplay(
                at: record.at.date.formatted(style),
                action: record.action.rawValue,
                target: record.target,
                result: DetailText.result(record.result),
                reason: record.reason,
                detail: record.detail)
        }
    }

    public var visibleStrings: [String] {
        var all = row.visibleStrings + [status, description, notes, totalCost]
        for link in (parent.map { [$0] } ?? []) + children { all += [link.name, link.status] }
        for run in runs {
            all += [run.host, run.started, run.ended, run.cost, run.outcome ?? "", run.jobVersion ?? ""]
        }
        for record in outwardActions {
            all += [record.at, record.action, record.target, record.result, record.reason ?? "", record.detail ?? ""]
        }
        return all.filter { !$0.isEmpty }
    }
}
