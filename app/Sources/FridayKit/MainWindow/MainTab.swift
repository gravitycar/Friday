import Foundation

public enum MainTab: String, CaseIterable, Sendable {
    case needsMe
    case handled

    public var title: String {
        switch self {
        case .needsMe: return MainWindowText.needsMeTitle
        case .handled: return MainWindowText.handledTitle
        }
    }

    public var emptyMessage: String {
        switch self {
        case .needsMe: return MainWindowText.needsMeEmpty
        case .handled: return MainWindowText.handledEmpty
        }
    }
}
