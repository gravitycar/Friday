import FridayKit
import SwiftUI

struct EngineStatusBar: View {
    let status: EngineFeed
    @Bindable var controls: EngineControlsModel

    var body: some View {
        let content = StatusBarContent.make(status.status)
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
                Circle()
                    .fill(Self.color(content.indicator))
                    .frame(width: 8, height: 8)
                    .accessibilityHidden(true)
                Text(content.text)
                    .accessibilityAddTraits(.updatesFrequently)
                if controls.activity != nil || content.indicator == .connecting {
                    ProgressView().controlSize(.small)
                }
                Spacer()
                ForEach(content.buttons, id: \.self) { button in
                    Button(StatusBarContent.label(button)) { controls.tap(button) }
                        .disabled(controls.activity != nil)
                }
            }
            if let error = controls.error {
                Text(error)
                    .foregroundStyle(.red)
                    .font(.caption)
                    .textSelection(.enabled)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .confirmationDialog(StatusText.stopTitle, isPresented: $controls.confirmingStop) {
            Button(StatusText.stopConfirm, role: .destructive) { Task { await controls.confirmStop() } }
            Button(StatusText.cancel, role: .cancel) { controls.cancelStop() }
        } message: {
            Text(StatusText.stopMessage)
        }
    }

    private static func color(_ indicator: StatusIndicator) -> Color {
        switch indicator {
        case .running: return .green
        case .paused, .pausedUsage: return .yellow
        case .stopped, .connecting: return .gray
        case .unreachable, .failed: return .red
        }
    }
}
