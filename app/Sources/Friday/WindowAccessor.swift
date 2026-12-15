import AppKit
import SwiftUI

struct WindowAccessor: NSViewRepresentable {
    let onWindow: @MainActor (NSWindow) -> Void

    func makeNSView(context: Context) -> NSView {
        let view = WindowObservingView()
        view.onWindow = onWindow
        return view
    }

    func updateNSView(_ nsView: NSView, context: Context) {}
}

private final class WindowObservingView: NSView {
    var onWindow: (@MainActor (NSWindow) -> Void)?
    private var reported = false

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        guard !reported, let window else { return }
        reported = true
        let callback = onWindow
        MainActor.assumeIsolated { callback?(window) }
    }
}
