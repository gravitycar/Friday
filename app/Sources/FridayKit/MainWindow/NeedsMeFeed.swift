import Foundation
import Observation

@MainActor
@Observable
public final class NeedsMeFeed {
    public typealias Fetch = @Sendable () async throws -> TaskList

    public private(set) var state: Loadable<[TaskRow]> = .loading

    @ObservationIgnored private let fetch: Fetch

    public init(fetch: @escaping Fetch) {
        self.fetch = fetch
    }

    public convenience init(client: EngineClient) {
        self.init(fetch: { try await client.call(Api.tasksNeedsMe, EmptyParams()) })
    }

    public func refresh() async {
        let fetch = self.fetch
        let result = await Loadable.capture { try await fetch().items }
        if case .loading = result, case .loaded = state { return }
        state = result
    }
}
