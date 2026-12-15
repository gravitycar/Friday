import FridayKit
import SwiftUI

struct TaskRowView<Bar: View>: View {
    let display: TaskRowDisplay
    let error: String?
    let bar: Bar

    init(display: TaskRowDisplay, error: String? = nil, @ViewBuilder bar: () -> Bar) {
        self.display = display
        self.error = error
        self.bar = bar()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack {
                Text(display.name).font(.headline)
                Spacer()
                bar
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
            if let error {
                Label(error, systemImage: "exclamationmark.triangle")
                    .foregroundStyle(.red)
                    .textSelection(.enabled)
            }
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(error.map { display.accessibilityLabel + ", " + $0 } ?? display.accessibilityLabel)
    }
}
