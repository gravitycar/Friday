import Foundation
import Observation

@MainActor
@Observable
public final class EngineFeed {
    public private(set) var status: Loadable<EngineStatus> = .loading

    @ObservationIgnored private let client: EngineClient

    public init(client: EngineClient) {
        self.client = client
    }

    public func refresh() async {
        let client = self.client
        let result = await Loadable.capture { try await client.call(Api.engineStatus, EmptyParams()) }
        if case .loading = result, case .loaded = status { return }
        status = result
    }
}
