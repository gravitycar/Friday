import FridayKit
import SwiftUI

struct TaskListTab: View {
    @Bindable var model: MainWindowModel
    let tab: MainTab

    private var selection: Binding<TaskHandle?> {
        switch tab {
        case .needsMe: return $model.needsMeSelection
        case .handled: return $model.handledSelection
        }
    }

    var body: some View {
        HSplitView {
            VStack(spacing: 0) {
                if tab == .handled {
                    HandledFilterBar(feed: model.handled)
                    Divider()
                }
                switch model.content(for: tab) {
                case .rows(let rows):
                    List(selection: selection) {
                        ForEach(rows, id: \.handle) { row in
                            TaskRowView(display: TaskRowDisplay(row)).tag(row.handle)
                        }
                    }
                case let content:
                    TabStateView(content: content, retry: model.retry)
                }
            }
            .frame(minWidth: 420)
            DetailPlaceholder(selection: selection.wrappedValue)
                .frame(minWidth: 240, maxWidth: .infinity, maxHeight: .infinity)
        }
    }
}
