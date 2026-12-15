/* Generated from contract/friday-api.schema.json by npm run gen:api. Do not edit. */

/**
 * UTC with milliseconds, exactly the output of JavaScript Date.toISOString().
 * 
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "Timestamp".
 */
export type Timestamp = string
/**
 * Opaque task handle. Never the numeric task id, and never shown to Mike.
 * 
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "TaskHandle".
 */
export type TaskHandle = string
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "JobKey".
 */
export type JobKey = ("reviews" | "mr-comments" | "pipelines" | "rebases" | "ad-hoc")
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "TaskStatus".
 */
export type TaskStatus = ("new" | "in progress" | "needs feedback" | "done-auto" | "done" | "cancelled")
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "CreatedBy".
 */
export type CreatedBy = ("job" | "mike" | "agent")
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "Host".
 */
export type Host = ("mac" | "bartleby")
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "ItemAction".
 */
export type ItemAction = ("done" | "dismiss" | "approve" | "open" | "resume")
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "OutwardAction".
 */
export type OutwardAction = ("reply_to_thread" | "resolve_thread" | "award_emoji" | "post_review_note" | "post_mr_comment" | "retry_job" | "rebase_mr" | "push_branch" | "force_push_branch")
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "ActionResult".
 */
export type ActionResult = ("done" | "would" | "refused")
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "JobMode".
 */
export type JobMode = ("dry-run" | "live")
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "JobField".
 */
export type JobField = ("enabled" | "mode" | "schedule" | "timezone" | "model" | "budget_usd")
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "EngineState".
 */
export type EngineState = ("running" | "paused" | "stopped" | "paused_usage")
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "EngineControl".
 */
export type EngineControl = ("pause" | "resume" | "stop")
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "ErrorCode".
 */
export type ErrorCode = ("bad_request" | "unsupported_version" | "unknown_method" | "not_found" | "not_allowed" | "invalid_value" | "engine_error")
/**
 * Every method the engine serves. Rules for each method are in the description of its params and result definitions.
 * 
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "MethodName".
 */
export type MethodName = ("engine.status" | "engine.pause" | "engine.resume" | "engine.stop" | "tasks.needsMe" | "tasks.handled" | "tasks.get" | "tasks.done" | "tasks.dismiss" | "tasks.approve" | "tasks.resumeCommand" | "jobs.list" | "jobs.checkField" | "jobs.setField" | "settings.get" | "settings.set" | "mcp.session" | "mcp.createTask" | "mcp.listTasks" | "mcp.getTask" | "mcp.addNote" | "mcp.finishTask" | "mcp.gitlabRead" | "mcp.action")
/**
 * Exactly the six editable job fields. There is no profile, action or command-line field.
 * 
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "JobFieldChange".
 */
export type JobFieldChange = ({
job: JobKey
field: "enabled"
value: boolean
} | {
job: JobKey
field: "mode"
value: JobMode
} | {
job: JobKey
field: "schedule"
value: string
} | {
job: JobKey
field: "timezone"
value: string
} | {
job: JobKey
field: "model"
value: string
} | {
job: JobKey
field: "budget_usd"
value: number
})
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "EngineSettingChange".
 */
export type EngineSettingChange = ({
field: "run_limit_mac"
value: number
} | {
field: "checkout_path"
value: string
})
/**
 * A Friday run's pass, issued by the engine for one Mac run and valid until that run ends. Only the MCP server of that run sends it.
 * 
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "RunBindingToken".
 */
export type RunBindingToken = string
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "ApiRequest".
 */
export type ApiRequest = ({
v: 1
rid: string
method: "engine.status"
params: EmptyParams
} | {
v: 1
rid: string
method: "engine.pause"
params: EmptyParams
} | {
v: 1
rid: string
method: "engine.resume"
params: EmptyParams
} | {
v: 1
rid: string
method: "engine.stop"
params: EmptyParams
} | {
v: 1
rid: string
method: "tasks.needsMe"
params: EmptyParams
} | {
v: 1
rid: string
method: "tasks.handled"
params: HandledQuery
} | {
v: 1
rid: string
method: "tasks.get"
params: TaskRef
} | {
v: 1
rid: string
method: "tasks.done"
params: TaskRef
} | {
v: 1
rid: string
method: "tasks.dismiss"
params: TaskRef
} | {
v: 1
rid: string
method: "tasks.approve"
params: TaskRef
} | {
v: 1
rid: string
method: "tasks.resumeCommand"
params: TaskRef
} | {
v: 1
rid: string
method: "jobs.list"
params: EmptyParams
} | {
v: 1
rid: string
method: "jobs.checkField"
params: JobFieldChange
} | {
v: 1
rid: string
method: "jobs.setField"
params: JobFieldChange
} | {
v: 1
rid: string
method: "settings.get"
params: EmptyParams
} | {
v: 1
rid: string
method: "settings.set"
params: EngineSettingChange
} | {
v: 1
rid: string
method: "mcp.session"
params: EmptyParams
binding?: RunBindingToken
} | {
v: 1
rid: string
method: "mcp.createTask"
params: McpCreateTaskParams
binding?: RunBindingToken
} | {
v: 1
rid: string
method: "mcp.listTasks"
params: McpListTasksParams
binding?: RunBindingToken
} | {
v: 1
rid: string
method: "mcp.getTask"
params: McpTaskName
binding?: RunBindingToken
} | {
v: 1
rid: string
method: "mcp.addNote"
params: McpAddNoteParams
binding?: RunBindingToken
} | {
v: 1
rid: string
method: "mcp.finishTask"
params: McpFinishTaskParams
binding?: RunBindingToken
} | {
v: 1
rid: string
method: "mcp.gitlabRead"
params: McpGitLabReadParams
binding?: RunBindingToken
} | {
v: 1
rid: string
method: "mcp.action"
params: McpActionParams
binding?: RunBindingToken
})
/**
 * A task status, or open (every task not closed), or needs me (the tasks in Friday Needs Me).
 * 
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "McpTaskStatusFilter".
 */
export type McpTaskStatusFilter = ("new" | "in progress" | "needs feedback" | "done-auto" | "done" | "cancelled" | "open" | "needs me")
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "McpGitLabAction".
 */
export type McpGitLabAction = ("reply_to_thread" | "resolve_thread" | "award_emoji" | "post_review_note" | "post_mr_comment" | "retry_job" | "rebase_mr")
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "ApiResponse".
 */
export type ApiResponse = ({
v: 1
rid: string
ok: true
result: {

}
} | {
v: 1
rid: (string | null)
ok: false
error: ApiError
})
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "ApiMessage".
 */
export type ApiMessage = (ApiRequest | ApiResponse)

/**
 * Friday engine API. Transport: Unix domain socket, UTF-8 newline-delimited JSON, one object per line, at most 4 MiB per message, one response per request in order. Every message carries "v": 1. Keys are snake_case. Timestamps are UTC ISO-8601 with milliseconds. Tasks are addressed only by opaque handle; no property is named id. Results are computed by the engine: the app displays lists, buttons, controls, editable fields and next runs as given and never reorders, filters or derives them. Per-method result types: engine.status -> EngineStatus; engine.pause -> EngineStatus; engine.resume -> EngineStatus; engine.stop -> EngineStatus; tasks.needsMe -> TaskList; tasks.handled -> HandledList; tasks.get -> TaskDetail; tasks.done -> TaskRow; tasks.dismiss -> TaskRow; tasks.approve -> TaskRow; tasks.resumeCommand -> ResumeCommand; jobs.list -> JobList; jobs.checkField -> NextRuns; jobs.setField -> JobView; settings.get -> EngineSettings; settings.set -> EngineSettings; mcp.session -> McpSession; mcp.createTask -> McpTask; mcp.listTasks -> McpTaskList; mcp.getTask -> McpTaskDetail; mcp.addNote -> McpTask; mcp.finishTask -> McpFinishResult; mcp.gitlabRead -> McpGitLabRead; mcp.action -> McpActionOutcome. The mcp. methods serve the MCP server only: a request to one may carry a binding, the pass of one Mac run, and no other method accepts it. Their tasks are addressed by name, and task results carry no handle.
 */
export interface ApiContract {

}
/**
 * One row in a task list. Every field is computed by the engine; the app must not reorder, filter or derive them.
 * 
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "TaskRow".
 */
export interface TaskRow {
handle: TaskHandle
name: string
job: JobKey
job_name: string
ref: string
ref_url: (string | null)
status: TaskStatus
created_by: CreatedBy
/**
 * True for an agent-created task Mike has not approved yet.
 */
awaiting_approval: boolean
updated_at: Timestamp
notes_first_line: string
/**
 * Buttons for this row, computed by the engine; display as given and never derive them in the app.
 */
actions: ItemAction[]
}
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "TaskLink".
 */
export interface TaskLink {
handle: TaskHandle
name: string
status: TaskStatus
}
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "RunSummary".
 */
export interface RunSummary {
host: Host
started_at: Timestamp
ended_at: (Timestamp | null)
cost_usd: (number | null)
outcome: (string | null)
job_commit: (string | null)
job_folder_dirty: (boolean | null)
}
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "ActionRecord".
 */
export interface ActionRecord {
at: Timestamp
action: OutwardAction
target: string
result: ActionResult
reason: (string | null)
run_started_at: (Timestamp | null)
detail: (string | null)
}
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "TaskDetail".
 */
export interface TaskDetail {
task: TaskRow
description: string
notes: string
cost_usd: number
created_at: Timestamp
closed_at: (Timestamp | null)
parent: (TaskLink | null)
children: TaskLink[]
/**
 * Oldest first.
 */
runs: RunSummary[]
/**
 * Oldest first.
 */
outward_actions: ActionRecord[]
}
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "ResumeCommand".
 */
export interface ResumeCommand {
host: Host
/**
 * One shell line for Terminal to run.
 */
command: string
}
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "EngineStatus".
 */
export interface EngineStatus {
api_version: 1
engine_version: string
state: EngineState
usage_paused_until: (Timestamp | null)
/**
 * Controls the app offers for this state, computed by the engine.
 */
controls: EngineControl[]
needs_me_count: number
running: {
mac: number
bartleby: number
}
}
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "JobFields".
 */
export interface JobFields {
enabled: (boolean | null)
mode: JobMode
schedule: (string | null)
timezone: (string | null)
model: string
budget_usd: number
}
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "JobProblem".
 */
export interface JobProblem {
file: string
field: (string | null)
line: (number | null)
message: string
using_last_good: boolean
}
/**
 * Read from the job folder on every call; there is no store-backed copy.
 * 
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "JobView".
 */
export interface JobView {
key: JobKey
name: string
job_file: string
folder: string
settings: (JobFields | null)
/**
 * Fields the app may offer for editing, computed by the engine.
 */
editable_fields: JobField[]
/**
 * Empty when the job is disabled or unscheduled.
 * 
 * @maxItems 3
 */
next_runs: []|[Timestamp]|[Timestamp, Timestamp]|[Timestamp, Timestamp, Timestamp]
problem: (JobProblem | null)
}
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "RepoView".
 */
export interface RepoView {
project: string
default_branch: string
test_only: boolean
}
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "EngineSettings".
 */
export interface EngineSettings {
run_limits: {
mac: number
}
checkout_path: string
/**
 * Read-only.
 */
repos: RepoView[]
}
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "ApiError".
 */
export interface ApiError {
code: ErrorCode
message: string
field: (string | null)
}
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "EmptyParams".
 */
export interface EmptyParams {

}
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "TaskRef".
 */
export interface TaskRef {
task: TaskHandle
}
/**
 * The engine defaults the range to the last 7 days. Matching is a case-insensitive name substring. Results are done-auto only, newest first.
 * 
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "HandledQuery".
 */
export interface HandledQuery {
from?: Timestamp
to?: Timestamp
search?: string
}
/**
 * Newest first; display as given.
 * 
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "TaskList".
 */
export interface TaskList {
items: TaskRow[]
}
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "HandledList".
 */
export interface HandledList {
from: Timestamp
to: Timestamp
search: (string | null)
items: TaskRow[]
}
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "JobList".
 */
export interface JobList {
/**
 * Registry order.
 */
jobs: JobView[]
}
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "NextRuns".
 */
export interface NextRuns {
/**
 * @maxItems 3
 */
next_runs: []|[Timestamp]|[Timestamp, Timestamp]|[Timestamp, Timestamp, Timestamp]
}
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "RequestEnvelope".
 */
export interface RequestEnvelope {
v: 1
rid: string
method: string
params: {

}
binding?: RunBindingToken
}
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "McpCreateTaskParams".
 */
export interface McpCreateTaskParams {
subject: string
ref: string
description?: string
prompt: string
host?: Host
}
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "McpListTasksParams".
 */
export interface McpListTasksParams {
status?: McpTaskStatusFilter
search?: string
limit?: number
}
/**
 * The name of a task. A bound run may leave it out to mean its own task.
 * 
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "McpTaskName".
 */
export interface McpTaskName {
task?: string
}
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "McpAddNoteParams".
 */
export interface McpAddNoteParams {
task?: string
text: string
}
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "McpFinishTaskParams".
 */
export interface McpFinishTaskParams {
task?: string
status: ("done-auto" | "done" | "needs feedback")
notes: string
fix?: McpFixRequest
}
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "McpFixRequest".
 */
export interface McpFixRequest {
summary: string
/**
 * @minItems 1
 * @maxItems 30
 */
threads: [{
thread: string
plan: string
}, ...({
thread: string
plan: string
})[]]
}
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "McpGitLabReadParams".
 */
export interface McpGitLabReadParams {
path: string
query?: {
[k: string]: (string | number | boolean) | undefined
}
all_pages?: boolean
max_pages?: number
as_text?: boolean
}
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "McpActionParams".
 */
export interface McpActionParams {
action: McpGitLabAction
request: {
[k: string]: unknown | undefined
}
}
/**
 * A task as the MCP server shows it. Tasks are named, never numbered: there is no handle.
 * 
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "McpTask".
 */
export interface McpTask {
name: string
job: JobKey
ref: string
ref_url: (string | null)
status: TaskStatus
created_by: CreatedBy
awaiting_approval: boolean
updated_at: Timestamp
cost_usd: number
notes_first_line: string
}
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "McpTaskLink".
 */
export interface McpTaskLink {
name: string
status: TaskStatus
}
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "McpTaskDetail".
 */
export interface McpTaskDetail {
task: McpTask
description: string
notes: string
parent: (McpTaskLink | null)
children: McpTaskLink[]
/**
 * Oldest first.
 */
runs: RunSummary[]
/**
 * Oldest first.
 */
outward_actions: ActionRecord[]
}
/**
 * Newest first.
 * 
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "McpTaskList".
 */
export interface McpTaskList {
tasks: McpTask[]
more: boolean
}
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "McpSession".
 */
export interface McpSession {
bound: boolean
task: (string | null)
job: (JobKey | null)
mode: (JobMode | null)
actions: McpGitLabAction[]
}
/**
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "McpFinishResult".
 */
export interface McpFinishResult {
task: McpTask
waiting_for_children: boolean
fix_task?: (string | null)
}
/**
 * data holds GitLab's own answer, with GitLab's own ids.
 * 
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "McpGitLabRead".
 */
export interface McpGitLabRead {
data: unknown
truncated: boolean
}
/**
 * detail holds GitLab's own ids.
 * 
 * This interface was referenced by `ApiContract`'s JSON-Schema
 * via the `definition` "McpActionOutcome".
 */
export interface McpActionOutcome {
action: OutwardAction
result: ActionResult
target: string
reason: (string | null)
detail: ({
[k: string]: (string | number | boolean) | undefined
} | null)
}
