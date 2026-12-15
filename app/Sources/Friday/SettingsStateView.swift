import FridayKit
import SwiftUI

struct SettingsStateView<Value: Sendable>: View {
    let state: Loadable<Value>
    let retry: () -> Void

    @Environment(\.startEngine) private var startEngine

    var body: some View {
        VStack(spacing: 10) {
            switch state {
            case .loading:
                ProgressView()
            case .unreachable:
                Text(MainWindowText.engineNotRunning)
                if let startEngine {
                    Button(MainWindowText.startEngine) { startEngine.run() }
                }
            case .failed(let message):
                Text(SettingsText.loadFailedHeading)
                Text(message).textSelection(.enabled)
                Button(MainWindowText.retry, action: retry)
            case .loaded:
                EmptyView()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding()
    }
}
