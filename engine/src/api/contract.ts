import type {
  EmptyParams,
  EngineSettingChange,
  EngineSettings,
  EngineStatus,
  HandledList,
  HandledQuery,
  JobFieldChange,
  JobList,
  JobView,
  McpActionOutcome,
  McpActionParams,
  McpAddNoteParams,
  McpCreateTaskParams,
  McpFinishResult,
  McpFinishTaskParams,
  McpGitLabRead,
  McpGitLabReadParams,
  McpListTasksParams,
  McpSession,
  McpTask,
  McpTaskDetail,
  McpTaskList,
  McpTaskName,
  MethodName,
  NextRuns,
  ResumeCommand,
  TaskDetail,
  TaskList,
  TaskRef,
  TaskRow,
} from './generated/contract-types.js';

export * from './generated/contract-types.js';

export const API_VERSION = 1 as const;
export const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;

export const METHOD_DEFS = {
  'engine.status': { params: 'EmptyParams', result: 'EngineStatus' },
  'engine.pause': { params: 'EmptyParams', result: 'EngineStatus' },
  'engine.resume': { params: 'EmptyParams', result: 'EngineStatus' },
  'engine.stop': { params: 'EmptyParams', result: 'EngineStatus' },
  'tasks.needsMe': { params: 'EmptyParams', result: 'TaskList' },
  'tasks.handled': { params: 'HandledQuery', result: 'HandledList' },
  'tasks.get': { params: 'TaskRef', result: 'TaskDetail' },
  'tasks.done': { params: 'TaskRef', result: 'TaskRow' },
  'tasks.dismiss': { params: 'TaskRef', result: 'TaskRow' },
  'tasks.approve': { params: 'TaskRef', result: 'TaskRow' },
  'tasks.resumeCommand': { params: 'TaskRef', result: 'ResumeCommand' },
  'jobs.list': { params: 'EmptyParams', result: 'JobList' },
  'jobs.checkField': { params: 'JobFieldChange', result: 'NextRuns' },
  'jobs.setField': { params: 'JobFieldChange', result: 'JobView' },
  'settings.get': { params: 'EmptyParams', result: 'EngineSettings' },
  'settings.set': { params: 'EngineSettingChange', result: 'EngineSettings' },
  'mcp.session': { params: 'EmptyParams', result: 'McpSession' },
  'mcp.createTask': { params: 'McpCreateTaskParams', result: 'McpTask' },
  'mcp.listTasks': { params: 'McpListTasksParams', result: 'McpTaskList' },
  'mcp.getTask': { params: 'McpTaskName', result: 'McpTaskDetail' },
  'mcp.addNote': { params: 'McpAddNoteParams', result: 'McpTask' },
  'mcp.finishTask': { params: 'McpFinishTaskParams', result: 'McpFinishResult' },
  'mcp.gitlabRead': { params: 'McpGitLabReadParams', result: 'McpGitLabRead' },
  'mcp.action': { params: 'McpActionParams', result: 'McpActionOutcome' },
} as const satisfies Record<MethodName, { params: string; result: string }>;

export interface MethodTypes {
  'engine.status': { params: EmptyParams; result: EngineStatus };
  'engine.pause': { params: EmptyParams; result: EngineStatus };
  'engine.resume': { params: EmptyParams; result: EngineStatus };
  'engine.stop': { params: EmptyParams; result: EngineStatus };
  'tasks.needsMe': { params: EmptyParams; result: TaskList };
  'tasks.handled': { params: HandledQuery; result: HandledList };
  'tasks.get': { params: TaskRef; result: TaskDetail };
  'tasks.done': { params: TaskRef; result: TaskRow };
  'tasks.dismiss': { params: TaskRef; result: TaskRow };
  'tasks.approve': { params: TaskRef; result: TaskRow };
  'tasks.resumeCommand': { params: TaskRef; result: ResumeCommand };
  'jobs.list': { params: EmptyParams; result: JobList };
  'jobs.checkField': { params: JobFieldChange; result: NextRuns };
  'jobs.setField': { params: JobFieldChange; result: JobView };
  'settings.get': { params: EmptyParams; result: EngineSettings };
  'settings.set': { params: EngineSettingChange; result: EngineSettings };
  'mcp.session': { params: EmptyParams; result: McpSession };
  'mcp.createTask': { params: McpCreateTaskParams; result: McpTask };
  'mcp.listTasks': { params: McpListTasksParams; result: McpTaskList };
  'mcp.getTask': { params: McpTaskName; result: McpTaskDetail };
  'mcp.addNote': { params: McpAddNoteParams; result: McpTask };
  'mcp.finishTask': { params: McpFinishTaskParams; result: McpFinishResult };
  'mcp.gitlabRead': { params: McpGitLabReadParams; result: McpGitLabRead };
  'mcp.action': { params: McpActionParams; result: McpActionOutcome };
}

export type ParamsOf<M extends MethodName> = MethodTypes[M]['params'];
export type ResultOf<M extends MethodName> = MethodTypes[M]['result'];

export const METHODS = Object.keys(METHOD_DEFS) as MethodName[];

export type McpMethodName = Extract<MethodName, `mcp.${string}`>;
export const MCP_METHODS = METHODS.filter((m): m is McpMethodName => m.startsWith('mcp.'));
