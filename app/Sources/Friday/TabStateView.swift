import FridayKit
import SwiftUI

struct TabStateView: View {
    let content: FridayKit.TabContent
    let retry: () -> Void

    @Environment(\.startEngine) private var startEngine

    var body: some View {
        VStack(spacing: 10) {
            switch content {
            case .progress:
                ProgressView()
            case .engineNotRunning:
                Text(MainWindowText.engineNotRunning)
                if let startEngine {
                    Button(MainWindowText.startEngine) { startEngine.run() }
                }
            case .failure(let message):
                Text(MainWindowText.loadFailedHeading)
                Text(message).textSelection(.enabled)
                Button(MainWindowText.retry, action: retry)
            case .empty(let message):
                Text(message).foregroundStyle(.secondary)
            case .rows:
                EmptyView()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding()
    }
}
