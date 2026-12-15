import Foundation
import Testing

@testable import FridayKit

private actor Gate {
    private var waiting: [CheckedContinuation<Void, any Error>] = []
    private var credits = 0
    private(set) var intervals: [Duration] = []

    func wait(_ interval: Duration) async throws {
        intervals.append(interval)
        if credits > 0 {
            credits -= 1
            return
        }
        try await withCheckedThrowingContinuation { waiting.append($0) }
    }

    func release() {
        if waiting.isEmpty { credits += 1 } else { waiting.removeFirst().resume() }
    }
}

@MainActor
private func settle(_ condition: () -> Bool) async {
    for _ in 0..<200 where !condition() { try? await Task.sleep(for: .milliseconds(10)) }
}

@MainActor
@Suite struct RefreshLoopTests {
    @Test func startTicksAtOnceAndEachReleaseTicksAgain() async {
        let gate = Gate()
        let loop = RefreshLoop(sleep: { try await gate.wait($0) })
        var runs = 0
        loop.add { runs += 1 }
        loop.start()
        loop.start()
        await settle { runs == 1 }
        #expect(runs == 1)
        await gate.release()
        await settle { runs == 2 }
        #expect(runs == 2)
        #expect(await gate.intervals.first == .seconds(2))
        loop.stop()
    }

    @Test func stopEndsTheLoop() async {
        let gate = Gate()
        let loop = RefreshLoop(sleep: { try await gate.wait($0) })
        var runs = 0
        loop.add { runs += 1 }
        loop.start()
        await settle { runs == 1 }
        loop.stop()
        await gate.release()
        try? await Task.sleep(for: .milliseconds(100))
        #expect(runs == 1)
    }

    @Test func refreshNowWhileIdleTicksAtOnce() async {
        let gate = Gate()
        let loop = RefreshLoop(sleep: { try await gate.wait($0) })
        var runs = 0
        loop.add { runs += 1 }
        loop.start()
        await settle { runs == 1 }
        loop.refreshNow()
        await settle { runs == 2 }
        #expect(runs == 2)
        loop.stop()
    }

    @Test func allRefreshersRunOnEachTick() async {
        let gate = Gate()
        let loop = RefreshLoop(sleep: { try await gate.wait($0) })
        var runs = 0
        for _ in 0..<3 { loop.add { runs += 1 } }
        loop.start()
        await settle { runs == 3 }
        #expect(runs == 3)
        loop.stop()
    }

    @Test func refreshNowDuringATickAddsExactlyOneTick() async {
        let gate = Gate()
        let loop = RefreshLoop(sleep: { try await gate.wait($0) })
        let hold = Gate()
        var runs = 0
        loop.add {
            runs += 1
            if runs == 1 { try? await hold.wait(.zero) }
        }
        loop.start()
        await settle { runs == 1 }
        loop.refreshNow()
        loop.refreshNow()
        await hold.release()
        await settle { runs == 2 }
        try? await Task.sleep(for: .milliseconds(100))
        #expect(runs == 2)
        loop.stop()
    }

    @Test func startTwiceRunsOneLoop() async {
        let gate = Gate()
        let loop = RefreshLoop(sleep: { try await gate.wait($0) })
        var runs = 0
        loop.add { runs += 1 }
        loop.start()
        loop.start()
        await settle { runs == 1 }
        await gate.release()
        await settle { runs == 2 }
        try? await Task.sleep(for: .milliseconds(100))
        #expect(runs == 2)
        #expect(loop.tickCount == 2)
        loop.stop()
    }

    @Test func periodicTickIsSkippedWhileATickRuns() async {
        let gate = Gate()
        let loop = RefreshLoop(sleep: { try await gate.wait($0) })
        let hold = Gate()
        var runs = 0
        loop.add {
            runs += 1
            if runs == 1 { try? await hold.wait(.zero) }
        }
        loop.start()
        await settle { runs == 1 }
        loop.refreshNow()
        await hold.release()
        await settle { runs == 2 }
        #expect(loop.tickCount == 2)
        loop.stop()
    }

    @Test func defaultIntervalIsTwoSeconds() {
        #expect(RefreshLoop.defaultInterval == .seconds(2))
    }
}
