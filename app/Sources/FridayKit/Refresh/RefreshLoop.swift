import Foundation

@MainActor
public final class RefreshLoop {
    public typealias Sleeper = @Sendable (Duration) async throws -> Void

    public static let defaultInterval: Duration = .seconds(2)

    public private(set) var tickCount = 0

    private let interval: Duration
    private let sleep: Sleeper
    private var refreshers: [@MainActor @Sendable () async -> Void] = []
    private var loop: Task<Void, Never>?
    private(set) var isTicking = false
    private var pending = false

    public init(
        interval: Duration = RefreshLoop.defaultInterval,
        sleep: @escaping Sleeper = { try await Task.sleep(for: $0) }
    ) {
        self.interval = interval
        self.sleep = sleep
    }

    public func add(_ refresher: @escaping @MainActor @Sendable () async -> Void) {
        refreshers.append(refresher)
    }

    public func start() {
        guard loop == nil else { return }
        loop = Task { [self] in
            await periodicTick()
            while !Task.isCancelled {
                do {
                    try await sleep(interval)
                } catch {
                    return
                }
                if Task.isCancelled { return }
                await periodicTick()
            }
        }
    }

    public func stop() {
        loop?.cancel()
        loop = nil
    }

    public func refreshNow() {
        if isTicking {
            pending = true
            return
        }
        isTicking = true
        Task { await drain() }
    }

    private func periodicTick() async {
        if isTicking { return }
        isTicking = true
        await drain()
    }

    private func drain() async {
        repeat {
            pending = false
            tickCount += 1
            await runAll()
        } while pending
        isTicking = false
    }

    private func runAll() async {
        let current = refreshers
        await withTaskGroup(of: Void.self) { group in
            for refresher in current {
                group.addTask { await refresher() }
            }
        }
    }
}
