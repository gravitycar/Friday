import Foundation
import Observation

@MainActor
@Observable
public final class SettingsModel {
    public let jobs: JobSettingsModel
    public let engine: EngineSettingsModel
    public private(set) var isActive = false

    @ObservationIgnored private let refresh: RefreshLoop

    public init(jobs: JobSettingsModel, engine: EngineSettingsModel, refresh: RefreshLoop) {
        self.jobs = jobs
        self.engine = engine
        self.refresh = refresh
        refresh.add { [weak self] in
            guard let self, self.isActive else { return }
            await self.jobs.refresh()
            await self.engine.refresh()
        }
    }

    public convenience init(client: EngineClient, refresh: RefreshLoop) {
        let jobs = JobSettingsModel(client: client)
        let engine = EngineSettingsModel(
            client: client,
            checkoutChanged: { [weak jobs] in await jobs?.refresh() })
        self.init(jobs: jobs, engine: engine, refresh: refresh)
    }

    public func activate() {
        isActive = true
        refresh.refreshNow()
    }

    public func deactivate() {
        isActive = false
        jobs.clearDrafts()
        engine.clearDrafts()
    }
}
