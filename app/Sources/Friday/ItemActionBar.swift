import FridayKit
import SwiftUI

struct ItemActionBar: View {
    let row: TaskRow
    let actions: ItemActions

    var body: some View {
        HStack(spacing: 8) {
            ForEach(actions.buttons(for: row), id: \.self) { action in
                Button(DetailText.label(action)) {
                    Task { await actions.perform(action, on: row) }
                }
                .buttonStyle(.borderless)
                .controlSize(.small)
                .disabled(actions.busy.contains(row.handle))
                .accessibilityLabel("\(DetailText.label(action)), \(row.name)")
            }
        }
    }
}
