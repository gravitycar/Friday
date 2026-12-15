import FridayKit
import SwiftUI
import os

struct MainWindowView: View {
    @Bindable var model: MainWindowModel
    let status: EngineFeed
    let controls: EngineControlsModel

    private static let logger = Logger(subsystem: "com.gravitycar.friday", category: "window")

    var body: some View {
        VStack(spacing: 0) {
            EngineStatusBar(status: status, controls: controls)
            Divider()
            TabView(selection: $model.selectedTab) {
                ForEach(MainTab.allCases, id: \.self) { tab in
                    TaskListTab(model: model, tab: tab)
                        .tabItem { Text(tab.title) }
                        .tag(tab)
                }
            }
        }
        .frame(minWidth: 720, minHeight: 420)
        .background(
            WindowAccessor { window in
                do {
                    try WindowFrameMemory.attach(to: window)
                } catch {
                    Self.logger.fault("Window frame memory failed: \(String(describing: error))")
                }
            })
    }
}
