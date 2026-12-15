import FridayKit
import SwiftUI

struct DetailPlaceholder: View {
    let selection: TaskHandle?

    var body: some View {
        if selection == nil {
            Text(MainWindowText.noSelection).foregroundStyle(.secondary)
        } else {
            EmptyView()
        }
    }
}
