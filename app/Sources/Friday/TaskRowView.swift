import FridayKit
import SwiftUI

struct TaskRowView: View {
    let display: TaskRowDisplay

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack {
                Text(display.name).font(.headline)
                Spacer()
                Text(display.updatedText).foregroundStyle(.secondary)
            }
            HStack(spacing: 6) {
                Text(display.jobName)
                if let url = display.refURL {
                    Link(display.refText, destination: url)
                } else {
                    Text(display.refText)
                }
            }
            if let notes = display.notesLine {
                Text(notes).foregroundStyle(.secondary).lineLimit(1)
            }
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(display.accessibilityLabel)
    }
}
