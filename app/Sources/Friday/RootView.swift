import FridayKit
import SwiftUI

struct RootView: View {
    let feed: EngineFeed

    var body: some View {
        Group {
            switch feed.status {
            case .loading:
                ProgressView()
            case .loaded(let status):
                Text("Engine: \(status.state.rawValue)")
            case .unreachable:
                Text("Friday's engine is not running")
            case .failed(let message):
                Text(message)
            }
        }
        .padding()
        .frame(minWidth: 360, minHeight: 200)
    }
}
