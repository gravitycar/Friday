import Foundation
import Observation

public enum ControlActivity: Equatable, Sendable {
    case control(EngineControl)
    case starting
}

@MainActor
@Observable
public final class EngineControlsModel {
    public typealias Perform = @Sendable (EngineControl) async throws -> EngineStatus

    public private(set) var activity: ControlActivity?
    public private(set) var error: String?
    public var confirmingStop = false

    @ObservationIgnored private let perform: Perform
    @ObservationIgnored private let starter: any EngineStarting
    @ObservationIgnored private let refresh: RefreshLoop

    public init(perform: @escaping Perform, starter: any EngineStarting, refresh: RefreshLoop) {
        self.perform = perform
        self.starter = starter
        self.refresh = refresh
    }

    public convenience init(client: EngineClient, refresh: RefreshLoop) {
        self.init(
            perform: { control in
                switch control {
                case .pause: return try await client.call(Api.enginePause, EmptyParams())
                case .resume: return try await client.call(Api.engineResume, EmptyParams())
                case .stop: return try await client.call(Api.engineStop, EmptyParams())
                }
            },
            starter: EngineStarter.live(), refresh: refresh)
    }

    public func tap(_ button: StatusButton) {
        guard activity == nil else { return }
        switch button {
        case .control(.stop):
            confirmingStop = true
        case .control(let control):
            Task { await run(control) }
        case .startEngine:
            Task { await startEngine() }
        case .retry:
            refresh.refreshNow()
        }
    }

    public func confirmStop() async {
        confirmingStop = false
        await run(.stop)
    }

    public func cancelStop() {
        confirmingStop = false
    }

    public func run(_ control: EngineControl) async {
        guard activity == nil else { return }
        activity = .control(control)
        error = nil
        let perform = self.perform
        let result = await Loadable.capture { try await perform(control) }
        switch result {
        case .failed(let message): error = message
        case .unreachable: error = StatusText.controlUnreachable
        case .loaded, .loading: break
        }
        activity = nil
        refresh.refreshNow()
    }

    public func startEngine() async {
        guard activity == nil else { return }
        activity = .starting
        error = nil
        do {
            try await starter.start()
        } catch let failure as EngineStartError {
            error = failure.message
        } catch {
            preconditionFailure("EngineStarter threw \(error)")
        }
        activity = nil
        refresh.refreshNow()
    }
}
