import SwiftUI

struct StartEngineAction {
    let run: @MainActor () -> Void
}

private struct StartEngineKey: EnvironmentKey {
    static let defaultValue: StartEngineAction? = nil
}

extension EnvironmentValues {
    var startEngine: StartEngineAction? {
        get { self[StartEngineKey.self] }
        set { self[StartEngineKey.self] = newValue }
    }
}
