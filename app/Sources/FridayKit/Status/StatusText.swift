import Foundation

public enum StatusText {
    public static let running = "Friday's engine is running"
    public static let paused = "Friday's engine is paused"
    public static let stopped = "Friday's engine is stopped"
    public static let pausedUsagePrefix = "Paused for usage until"
    public static let pausedUsageNoTime = "Paused for usage (the engine sent no end time)"
    public static let connecting = "Connecting to Friday's engine…"
    public static let pause = "Pause"
    public static let resume = "Resume"
    public static let stop = "Stop"
    public static let retry = "Retry"
    public static let stopTitle = "Stop Friday's engine?"
    public static let stopMessage = "Stopping ends every running agent. Their tasks go to Friday Needs Me."
    public static let stopConfirm = "Stop"
    public static let cancel = "Cancel"
    public static let controlUnreachable = "Friday could not reach the engine."
    public static let notInstalled =
        "Friday's engine is not installed. Run npm run service:install in the engine folder of the Friday checkout."
}
