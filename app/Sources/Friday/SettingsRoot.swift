import FridayKit
import SwiftUI

struct SettingsRoot: View {
    let model: SettingsModel

    var body: some View {
        TabView {
            JobsSettingsTab(model: model.jobs, retry: { model.activate() })
                .tabItem { Label(SettingsText.jobsTab, systemImage: "list.bullet") }
            EngineSettingsTab(model: model.engine, retry: { model.activate() })
                .tabItem { Label(SettingsText.engineTab, systemImage: "gearshape") }
        }
        .frame(width: 720, height: 480)
        .onAppear { model.activate() }
        .onDisappear { model.deactivate() }
    }
}
