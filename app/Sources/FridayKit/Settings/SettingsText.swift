import Foundation

public enum SettingsText {
    public static let jobsTab = "Jobs"
    public static let engineTab = "Engine"
    public static let editPrompt = "Edit Prompt…"
    public static let showJobFolder = "Show Job Folder"
    public static let save = "Save"
    public static let revert = "Revert"
    public static let choose = "Choose…"
    public static let on = "On"
    public static let off = "Off"
    public static let nextRuns = "Next runs"
    public static let nextRunsWithChange = "Next runs with this change"
    public static let noUpcomingRuns = "No upcoming runs."
    public static let noSchedule = "Ad-hoc tasks run when you create them, so this job has no schedule."
    public static let checking = "Checking…"
    public static let usingLastGood = "Friday keeps using the last good version until you fix the file."
    public static let notRunning = "This job does not run until you fix the file."
    public static let runLimitMac = "Mac runs at once"
    public static let bartlebyOneAtATime = "Bartleby: one task at a time"
    public static let checkoutPath = "Friday checkout"
    public static let repos = "Repos"
    public static let testOnly = "test only"
    public static let enterValue = "Enter a value."
    public static let enterDollars = "Enter an amount in US dollars, such as 5."
    public static let enterWholeNumber = "Enter a whole number, such as 2."
    public static let engineUnreachable = "Friday could not reach the engine."
    public static let loadFailedHeading = "Friday could not load its settings."

    public static let checkoutUnknown = "Friday does not know its checkout folder yet."

    public static func outsideJobsFolder(_ job: JobKey) -> String {
        "The engine named a place for \(job.rawValue) that is not inside the jobs folder of the Friday checkout."
    }

    public static func message(for error: any Error) -> String {
        guard let error = error as? EngineClientError else { return String(describing: error) }
        switch error {
        case .api(let apiError): return apiError.message
        case .unreachable: return engineUnreachable
        case .protocolViolation(let message): return "Friday could not read the engine's answer: \(message)"
        case .configuration(let message): return message
        }
    }
}
