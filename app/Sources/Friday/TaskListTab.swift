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
                    HandledFilterBar(model: model)
                    Divider()
                }
                switch model.content(for: tab) {
                case .rows(let rows):
                    List(selection: selection) {
                        ForEach(rows, id: \.handle) { row in
                            TaskRowView(
                                display: TaskRowDisplay(row), error: model.actions.error(for: row.handle)
                            ) {
                                ItemActionBar(row: row, actions: model.actions)
                            }
                            .tag(row.handle)
                            .contextMenu {
                                ForEach(model.actions.buttons(for: row), id: \.self) { action in
                                    Button(DetailText.label(action)) {
                                        Task { await model.actions.perform(action, on: row) }
                                    }
                                }
                            }
                        }
                    }
                case let content:
                    TabStateView(content: content, retry: model.retry)
                }
            }
            .frame(minWidth: 420)
            TaskDetailView(model: model, tab: tab, selection: selection.wrappedValue)
                .frame(minWidth: 240, maxWidth: .infinity, maxHeight: .infinity)
        }
    }
}
