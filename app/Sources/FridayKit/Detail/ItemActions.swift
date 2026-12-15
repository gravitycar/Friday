import Foundation
import Observation

@MainActor
@Observable
public final class ItemActions {
    public typealias Change = @Sendable (ItemAction, TaskHandle) async throws -> Void
    public typealias ResumeFetch = @Sendable (TaskHandle) async throws -> ResumeCommand

    public private(set) var errors: [TaskHandle: String] = [:]
    public private(set) var busy: Set<TaskHandle> = []

    @ObservationIgnored private let change: Change
    @ObservationIgnored private let resume: ResumeFetch
    @ObservationIgnored private let refresh: RefreshLoop
    @ObservationIgnored private let terminal: any TerminalOpening
    @ObservationIgnored private let opener: any URLOpening

    public init(
        change: @escaping Change,
        resume: @escaping ResumeFetch,
        refresh: RefreshLoop,
        terminal: any TerminalOpening,
        opener: any URLOpening
    ) {
        self.change = change
        self.resume = resume
        self.refresh = refresh
        self.terminal = terminal
        self.opener = opener
    }

    public convenience init(client: EngineClient, refresh: RefreshLoop) {
        self.init(
            change: { action, handle in
                let ref = TaskRef(task: handle)
                switch action {
                case .done: _ = try await client.call(Api.tasksDone, ref)
                case .dismiss: _ = try await client.call(Api.tasksDismiss, ref)
                case .approve: _ = try await client.call(Api.tasksApprove, ref)
                case .open, .resume: preconditionFailure("not an engine change: \(action)")
                }
            },
            resume: { try await client.call(Api.tasksResumeCommand, TaskRef(task: $0)) },
            refresh: refresh,
            terminal: TerminalLauncher(),
            opener: WorkspaceOpener())
    }

    public func buttons(for row: TaskRow) -> [ItemAction] {
        row.actions
    }

    public func error(for handle: TaskHandle) -> String? {
        errors[handle]
    }

    public func prune(keeping handles: Set<TaskHandle>) {
        errors = errors.filter { handles.contains($0.key) }
        busy = busy.intersection(handles)
    }

    public func perform(_ action: ItemAction, on row: TaskRow) async {
        guard row.actions.contains(action) else {
            preconditionFailure("\(action) is not offered on this row")
        }
        let handle = row.handle
        if busy.contains(handle) { return }
        busy.insert(handle)
        errors[handle] = nil
        defer { busy.remove(handle) }

        switch action {
        case .done, .dismiss, .approve:
            let change = self.change
            let result = await Loadable.capture { try await change(action, handle) }
            if case .loaded = result {
                refresh.refreshNow()
            } else {
                record(result, for: handle)
            }
        case .open:
            guard let target = OpenTarget(row.refUrl) else {
                errors[handle] = DetailText.linkNotOpenable
                return
            }
            do {
                try opener.open(target)
            } catch let error as OpenError {
                errors[handle] = error.message
            } catch {
                errors[handle] = String(describing: error)
            }
        case .resume:
            let resume = self.resume
            let result = await Loadable.capture { try await resume(handle) }
            guard case .loaded(let command) = result else {
                record(result, for: handle)
                return
            }
            do {
                try await terminal.open(command.command)
            } catch let error as TerminalError {
                errors[handle] = error.message
            } catch {
                errors[handle] = String(describing: error)
            }
        }
    }

    private func record<T: Sendable>(_ result: Loadable<T>, for handle: TaskHandle) {
        switch result {
        case .unreachable: errors[handle] = DetailText.engineNotRunningAction
        case .failed(let message): errors[handle] = message
        case .loading, .loaded: break
        }
    }
}
