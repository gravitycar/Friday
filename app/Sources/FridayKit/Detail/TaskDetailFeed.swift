import Foundation
import Observation

@MainActor
@Observable
public final class TaskDetailFeed {
    public typealias Fetch = @Sendable (TaskHandle) async throws -> TaskDetail

    public private(set) var handle: TaskHandle?
    public private(set) var state: Loadable<TaskDetail> = .loading

    @ObservationIgnored private let fetch: Fetch
    @ObservationIgnored private var generation = 0

    public init(fetch: @escaping Fetch) {
        self.fetch = fetch
    }

    public convenience init(client: EngineClient) {
        self.init(fetch: { try await client.call(Api.tasksGet, TaskRef(task: $0)) })
    }

    public func show(_ new: TaskHandle?) async {
        if new == handle { return }
        handle = new
        generation += 1
        state = .loading
        await refresh()
    }

    public func refresh() async {
        guard let handle else { return }
        let generation = self.generation
        let fetch = self.fetch
        let result = await Loadable.capture { try await fetch(handle) }
        if generation != self.generation { return }
        if case .loading = result, case .loaded = state { return }
        state = result
    }
}
