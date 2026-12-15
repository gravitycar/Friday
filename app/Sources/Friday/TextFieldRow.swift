import FridayKit
import SwiftUI

struct TextFieldRow: View {
    let label: String
    let text: String
    let draft: FieldDraft?
    let onEdit: (String) -> Void
    let onSave: () -> Void
    let onRevert: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            LabeledContent(label) {
                HStack {
                    TextField(label, text: Binding(get: { text }, set: { onEdit($0) }))
                        .labelsHidden()
                        .onSubmit(onSave)
                        .onExitCommand(perform: onRevert)
                    if let draft {
                        Button(SettingsText.save, action: onSave)
                            .controlSize(.small)
                            .disabled(draft.state == .saving)
                        Button(SettingsText.revert, action: onRevert)
                            .controlSize(.small)
                    }
                }
            }
            caption
        }
    }

    @ViewBuilder private var caption: some View {
        switch draft?.state {
        case .checking:
            Text(SettingsText.checking).font(.caption).foregroundStyle(.secondary)
        case .refused(let message):
            Text(message)
                .font(.caption)
                .foregroundStyle(.red)
                .textSelection(.enabled)
                .accessibilityLabel("\(label): \(message)")
        case .saving:
            ProgressView().controlSize(.small)
        case .editing, .accepted, nil:
            EmptyView()
        }
    }
}
