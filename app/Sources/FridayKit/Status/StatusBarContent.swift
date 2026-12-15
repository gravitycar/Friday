import Foundation

public enum StatusIndicator: Equatable, Sendable {
    case running, paused, stopped, pausedUsage, unreachable, connecting, failed
}

public enum StatusButton: Hashable, Sendable {
    case control(EngineControl)
    case startEngine
    case retry
}

public struct StatusBarContent: Equatable, Sendable {
    public let indicator: StatusIndicator
    public let text: String
    public let buttons: [StatusButton]

    public static func make(
        _ status: Loadable<EngineStatus>,
        now: Date = .now,
        timeZone: TimeZone = .current,
        locale: Locale = .current
    ) -> StatusBarContent {
        switch status {
        case .loading:
            return StatusBarContent(indicator: .connecting, text: StatusText.connecting, buttons: [])
        case .unreachable:
            return StatusBarContent(
                indicator: .unreachable, text: MainWindowText.engineNotRunning, buttons: [.startEngine])
        case .failed(let message):
            return StatusBarContent(indicator: .failed, text: message, buttons: [.retry])
        case .loaded(let engine):
            let buttons = engine.controls.map(StatusButton.control)
            switch engine.state {
            case .running:
                return StatusBarContent(indicator: .running, text: StatusText.running, buttons: buttons)
            case .paused:
                return StatusBarContent(indicator: .paused, text: StatusText.paused, buttons: buttons)
            case .stopped:
                return StatusBarContent(indicator: .stopped, text: StatusText.stopped, buttons: buttons)
            case .pausedUsage:
                let text: String
                if let until = engine.usagePausedUntil {
                    let when = format(until.date, now: now, timeZone: timeZone, locale: locale)
                    text = "\(StatusText.pausedUsagePrefix) \(when)"
                } else {
                    text = StatusText.pausedUsageNoTime
                }
                return StatusBarContent(indicator: .pausedUsage, text: text, buttons: buttons)
            }
        }
    }

    public static func label(_ button: StatusButton) -> String {
        switch button {
        case .control(.pause): return StatusText.pause
        case .control(.resume): return StatusText.resume
        case .control(.stop): return StatusText.stop
        case .startEngine: return MainWindowText.startEngine
        case .retry: return StatusText.retry
        }
    }

    private static func format(_ date: Date, now: Date, timeZone: TimeZone, locale: Locale) -> String {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        calendar.locale = locale
        if calendar.isDate(date, inSameDayAs: now) {
            var style = Date.FormatStyle().hour().minute()
            style.timeZone = timeZone
            style.locale = locale
            return date.formatted(style)
        }
        var style = Date.FormatStyle(date: .abbreviated, time: .shortened)
        style.timeZone = timeZone
        style.locale = locale
        return date.formatted(style)
    }
}
