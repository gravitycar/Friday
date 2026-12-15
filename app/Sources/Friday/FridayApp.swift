import FridayKit
import SwiftUI

@main
struct FridayApp: App {
    @State private var feed: EngineFeed
    @State private var main: MainWindowModel
    private let refresh: RefreshLoop

    init() {
        let client = EngineClient.live()
        let feed = EngineFeed(client: client)
        let refresh = RefreshLoop()
        refresh.add { await feed.refresh() }
        let main = MainWindowModel(client: client, refresh: refresh)
        refresh.start()
        _feed = State(initialValue: feed)
        _main = State(initialValue: main)
        self.refresh = refresh
    }

    var body: some Scene {
        Window("Friday", id: "main") {
            MainWindowView(model: main)
        }
        .defaultSize(width: 960, height: 620)
        Settings {
            SettingsRoot()
        }
    }
}
