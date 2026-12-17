import AppKit
import FridayKit
import SwiftUI

struct MainWindowView: View {
    @Bindable var model: MainWindowModel
    let status: EngineFeed
    let controls: EngineControlsModel

    @State private var frameMemory: WindowFrameMemory?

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
                window.isRestorable = false
                let target = WindowFrameMemory.restore(
                    window, screens: NSScreen.screens.map(\.visibleFrame))
                frameMemory = WindowFrameMemory(window: window)
                DispatchQueue.main.async {
                    if window.frame != target { window.setFrame(target, display: true) }
                }
            })
    }
}
