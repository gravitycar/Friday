import FridayKit
import SwiftUI

@main
struct FridayApp: App {
    @State private var feed: EngineFeed
    private let refresh: RefreshLoop

    init() {
        let feed = EngineFeed(client: .live())
        let refresh = RefreshLoop()
        refresh.add { await feed.refresh() }
        refresh.start()
        _feed = State(initialValue: feed)
        self.refresh = refresh
    }

    var body: some Scene {
        Window("Friday", id: "main") {
            RootView(feed: feed)
        }
        Settings {
            SettingsRoot()
        }
    }
}
