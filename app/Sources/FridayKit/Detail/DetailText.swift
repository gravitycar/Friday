import Foundation

public enum DetailText {
    public static let selectPrompt = "Select an item to see its details."
    public static let loadFailedHeading = "Friday could not load this item."
    public static let description = "Description"
    public static let notes = "Notes"
    public static let children = "Child tasks"
    public static let parent = "Parent task"
    public static let runs = "Runs"
    public static let outwardActions = "Outward actions"
    public static let totalCost = "Total cost"
    public static let noDescription = "No description."
    public static let noNotes = "No notes yet."
    public static let noRuns = "No runs yet."
    public static let noActions = "No outward actions."
    public static let runRunning = "Running"
    public static let costUnknown = "Cost not recorded"
    public static let uncommittedJob = "with uncommitted job changes"
    public static let engineNotRunningAction = "Friday's engine is not running. Try again when it is."
    public static let linkNotOpenable = "Friday cannot open this item's link."

    public static func label(_ action: ItemAction) -> String {
        switch action {
        case .done: return "Done"
        case .dismiss: return "Dismiss"
        case .approve: return "Approve"
        case .open: return "Open"
        case .resume: return "Resume"
        }
    }

    public static func result(_ result: ActionResult) -> String {
        switch result {
        case .done: return "Done"
        case .would: return "Would do (dry run)"
        case .refused: return "Refused"
        }
    }

    public static func host(_ host: Host) -> String {
        switch host {
        case .mac: return "Mac"
        case .bartleby: return "Bartleby"
        }
    }

    public static func status(_ status: TaskStatus) -> String {
        status.rawValue
    }
}
