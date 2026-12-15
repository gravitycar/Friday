import Foundation

public struct EngineMethod<Params: Codable & Sendable, Result: Codable & Sendable>: Sendable {
    public let name: String
    public let timeout: Duration
}

public struct AnyEngineMethod: Sendable {
    public let name: String
    public let roundTripParams: @Sendable (Data) throws -> Data
    public let roundTripResult: @Sendable (Data) throws -> Data

    init<P, R>(_ method: EngineMethod<P, R>) {
        self.name = method.name
        self.roundTripParams = { data in
            try ContractCoding.encoder().encode(try ContractCoding.decoder().decode(P.self, from: data))
        }
        self.roundTripResult = { data in
            try ContractCoding.encoder().encode(try ContractCoding.decoder().decode(R.self, from: data))
        }
    }
}

public enum Api {
    public static let readTimeout: Duration = .seconds(3)
    public static let writeTimeout: Duration = .seconds(10)
    public static let stopTimeout: Duration = .seconds(25)

    public static let engineStatus = EngineMethod<EmptyParams, EngineStatus>(
        name: "engine.status", timeout: readTimeout)
    public static let enginePause = EngineMethod<EmptyParams, EngineStatus>(name: "engine.pause", timeout: writeTimeout)
    public static let engineResume = EngineMethod<EmptyParams, EngineStatus>(
        name: "engine.resume", timeout: writeTimeout)
    public static let engineStop = EngineMethod<EmptyParams, EngineStatus>(name: "engine.stop", timeout: stopTimeout)
    public static let tasksNeedsMe = EngineMethod<EmptyParams, TaskList>(name: "tasks.needsMe", timeout: readTimeout)
    public static let tasksHandled = EngineMethod<HandledQuery, HandledList>(
        name: "tasks.handled", timeout: readTimeout)
    public static let tasksGet = EngineMethod<TaskRef, TaskDetail>(name: "tasks.get", timeout: readTimeout)
    public static let tasksDone = EngineMethod<TaskRef, TaskRow>(name: "tasks.done", timeout: writeTimeout)
    public static let tasksDismiss = EngineMethod<TaskRef, TaskRow>(name: "tasks.dismiss", timeout: writeTimeout)
    public static let tasksApprove = EngineMethod<TaskRef, TaskRow>(name: "tasks.approve", timeout: writeTimeout)
    public static let tasksResumeCommand = EngineMethod<TaskRef, ResumeCommand>(
        name: "tasks.resumeCommand", timeout: readTimeout)
    public static let jobsList = EngineMethod<EmptyParams, JobList>(name: "jobs.list", timeout: readTimeout)
    public static let jobsCheckField = EngineMethod<JobFieldChange, NextRuns>(
        name: "jobs.checkField", timeout: readTimeout)
    public static let jobsSetField = EngineMethod<JobFieldChange, JobView>(name: "jobs.setField", timeout: writeTimeout)
    public static let settingsGet = EngineMethod<EmptyParams, EngineSettings>(
        name: "settings.get", timeout: readTimeout)
    public static let settingsSet = EngineMethod<EngineSettingChange, EngineSettings>(
        name: "settings.set", timeout: writeTimeout)

    public static let all: [AnyEngineMethod] = [
        AnyEngineMethod(engineStatus),
        AnyEngineMethod(enginePause),
        AnyEngineMethod(engineResume),
        AnyEngineMethod(engineStop),
        AnyEngineMethod(tasksNeedsMe),
        AnyEngineMethod(tasksHandled),
        AnyEngineMethod(tasksGet),
        AnyEngineMethod(tasksDone),
        AnyEngineMethod(tasksDismiss),
        AnyEngineMethod(tasksApprove),
        AnyEngineMethod(tasksResumeCommand),
        AnyEngineMethod(jobsList),
        AnyEngineMethod(jobsCheckField),
        AnyEngineMethod(jobsSetField),
        AnyEngineMethod(settingsGet),
        AnyEngineMethod(settingsSet),
    ]
}
