import FridayKit
import SwiftUI

@main
struct FridayApp: App {
    @State private var feed: EngineFeed
    @State private var main: MainWindowModel
    @State private var controls: EngineControlsModel
    @State private var settings: SettingsModel
    @NSApplicationDelegateAdaptor(FridayAppDelegate.self) private var appDelegate
    private let attention: AttentionController
    private let refresh: RefreshLoop

    init() {
        let client = EngineClient.live()
        let feed = EngineFeed(client: client)
        let refresh = RefreshLoop()
        refresh.add { await feed.refresh() }
        let main = MainWindowModel(client: client, refresh: refresh)
        let controls = EngineControlsModel(client: client, refresh: refresh)
        let settings = SettingsModel(client: client, refresh: refresh)
        let attention = AttentionController(dock: AppKitDock(), store: UserDefaultsSeenItemStore())
        attention.observe(main.needsMe)
        refresh.start()
        _controls = State(initialValue: controls)
        _settings = State(initialValue: settings)
        self.attention = attention
        _feed = State(initialValue: feed)
        _main = State(initialValue: main)
        self.refresh = refresh
    }

    var body: some Scene {
        Window("Friday", id: "main") {
            MainWindowView(model: main, status: feed, controls: controls)
                .environment(\.startEngine, StartEngineAction { controls.tap(.startEngine) })
        }
        .defaultSize(width: 960, height: 620)
        Settings {
            SettingsRoot(model: settings)
                .environment(\.startEngine, StartEngineAction { controls.tap(.startEngine) })
        }
    }
}
