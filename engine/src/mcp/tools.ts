import type { McpMethodName } from '../api/contract.js';

export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  audience: 'all' | 'run';
  kind: 'task' | 'gitlab';
  timeoutMs: number;
  toRequest(args: Record<string, unknown>): { method: McpMethodName; params: Record<string, unknown> };
}

const TASK_TIMEOUT_MS = 10_000;
const GITLAB_TIMEOUT_MS = 120_000;

const STATUSES = ['new', 'in progress', 'needs feedback', 'done-auto', 'done', 'cancelled', 'open', 'needs me'];

function schema(properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> {
  return { type: 'object', additionalProperties: false, properties, required };
}

const TASK_NAME_PROP = {
  type: 'string',
  minLength: 1,
  maxLength: 200,
  description: "The task's name, exactly as Friday shows it.",
};

function taskTool(
  name: string,
  method: McpMethodName,
  description: string,
  inputSchema: Record<string, unknown>,
): McpToolDef {
  return {
    name,
    description,
    inputSchema,
    audience: 'all',
    kind: 'task',
    timeoutMs: TASK_TIMEOUT_MS,
    toRequest: (args) => ({ method, params: args }),
  };
}

export const TASK_TOOLS: readonly McpToolDef[] = [
  taskTool(
    'create_task',
    'mcp.createTask',
    'Create a Friday task. Friday names it from the subject and the ref. When Mike creates a task it starts at once. When an agent creates one, it waits in Friday Needs Me until Mike approves it. host is mac unless the task must run on Bartleby.',
    schema(
      {
        subject: { type: 'string', minLength: 1, maxLength: 80, description: 'A short subject for the task name.' },
        ref: {
          type: 'string',
          minLength: 1,
          maxLength: 300,
          description: 'What the task is about, such as sc-47293 or metarouter/ion!4657.',
        },
        description: {
          type: 'string',
          maxLength: 4000,
          description: 'What needs doing, for the person reading the task.',
        },
        prompt: { type: 'string', minLength: 1, description: 'The instructions for the run that does the task.' },
        host: { type: 'string', enum: ['mac', 'bartleby'], description: 'Where the task runs. Defaults to mac.' },
      },
      ['subject', 'ref', 'prompt'],
    ),
  ),
  taskTool(
    'list_tasks',
    'mcp.listTasks',
    'List Friday tasks, newest first. status may be a task status, open, or needs me. A run sees only its own task, its parent and its children.',
    schema({
      status: { type: 'string', enum: STATUSES, description: 'Only tasks with this status.' },
      search: { type: 'string', maxLength: 200, description: 'Only tasks whose name contains this text.' },
      limit: { type: 'integer', minimum: 1, maximum: 100, description: 'How many tasks to return. Defaults to 20.' },
    }),
  ),
  taskTool(
    'get_task',
    'mcp.getTask',
    "Read one task: its description, notes, runs, outward actions, parent and children. Leave task out inside a run to read the run's own task.",
    schema({ task: TASK_NAME_PROP }),
  ),
  taskTool(
    'add_note',
    'mcp.addNote',
    "Add a note to a task. Inside a run, notes go on the run's own task only.",
    schema(
      {
        task: TASK_NAME_PROP,
        text: { type: 'string', minLength: 1, maxLength: 32000, description: 'The note.' },
      },
      ['text'],
    ),
  ),
  taskTool(
    'finish_task',
    'mcp.finishTask',
    "Call exactly once at the end of a run. status done-auto when everything is settled, or needs feedback with every open question in notes. Mike's own finish closes the task as done. Pass fix only when your job's prompt asks for it.",
    schema(
      {
        task: TASK_NAME_PROP,
        status: { type: 'string', enum: ['done-auto', 'done', 'needs feedback'], description: 'How the task ended.' },
        notes: { type: 'string', minLength: 1, maxLength: 32000, description: 'What was done, or what is still open.' },
        fix: {
          type: 'object',
          additionalProperties: false,
          description: 'A request for one fix task on Bartleby. Only for a job whose prompt asks for it.',
          properties: {
            summary: {
              type: 'string',
              minLength: 1,
              maxLength: 80,
              pattern: '^[^\\r\\n]+$',
              description: 'A few words naming the fixes.',
            },
            threads: {
              type: 'array',
              minItems: 1,
              maxItems: 30,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  thread: { type: 'string', pattern: '^[0-9a-f]{1,64}$', description: 'The thread id.' },
                  plan: {
                    type: 'string',
                    minLength: 1,
                    maxLength: 4000,
                    description: 'Exactly what to change, where, and which test covers it.',
                  },
                },
                required: ['thread', 'plan'],
              },
            },
          },
          required: ['summary', 'threads'],
        },
      },
      ['status', 'notes'],
    ),
  ),
];

const REF_PROP = {
  type: 'string',
  description: "The merge request, such as metarouter/ion!4657. Leave it out to use the task's own ref.",
};
const DRY_RUN_NOTE = ' In a dry-run job the result is would and nothing is posted.';

function actionTool(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[] = [],
): McpToolDef {
  return {
    name,
    description: description + DRY_RUN_NOTE,
    inputSchema: schema({ ref: REF_PROP, ...properties }, required),
    audience: 'run',
    kind: 'gitlab',
    timeoutMs: GITLAB_TIMEOUT_MS,
    toRequest: (args) => ({ method: 'mcp.action', params: { action: name, request: args } }),
  };
}

const THREAD_PROP = { type: 'string', description: 'The discussion id of the thread.' };
const BODY_PROP = { type: 'string', minLength: 1, description: 'The text to post.' };

export const RUN_TOOLS: readonly McpToolDef[] = [
  {
    name: 'gitlab_read',
    description:
      'Read from GitLab with a GET. path is a GitLab API path such as projects/metarouter%2Fion/merge_requests/4657. Set all_pages for a list, as_text for a job trace. Answers over 1 MiB are refused, and a long text keeps its last 1 MiB with truncated true.',
    inputSchema: schema(
      {
        path: { type: 'string', minLength: 1, maxLength: 2000, description: 'The GitLab API path, with no host.' },
        query: {
          type: 'object',
          additionalProperties: { oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }] },
          description: 'Query parameters.',
        },
        all_pages: { type: 'boolean', description: 'Follow every page of a list.' },
        max_pages: {
          type: 'integer',
          minimum: 1,
          maximum: 20,
          description: 'The most pages to follow. Defaults to 5.',
        },
        as_text: { type: 'boolean', description: 'Return the answer as text, as for a job trace.' },
      },
      ['path'],
    ),
    audience: 'run',
    kind: 'gitlab',
    timeoutMs: GITLAB_TIMEOUT_MS,
    toRequest: (args) => ({ method: 'mcp.gitlabRead', params: args }),
  },
  actionTool(
    'reply_to_thread',
    'Reply to a review thread on the merge request.',
    { thread: THREAD_PROP, body: BODY_PROP },
    ['thread', 'body'],
  ),
  actionTool('resolve_thread', 'Resolve a review thread on the merge request.', { thread: THREAD_PROP }, ['thread']),
  actionTool(
    'award_emoji',
    'Add an emoji to a note on the merge request.',
    {
      note: { type: 'integer', description: 'The GitLab note id.' },
      name: { type: 'string', minLength: 1, description: 'The emoji name, such as thumbsup.' },
      thread: THREAD_PROP,
    },
    ['note', 'name'],
  ),
  actionTool(
    'post_review_note',
    'Post a review note on a line of the merge request diff.',
    {
      head_sha: { type: 'string', description: 'The head commit the note is about.' },
      file: { type: 'string', minLength: 1, description: 'The file path in the diff.' },
      new_line: { type: 'integer', description: 'The line in the new file.' },
      old_line: { type: 'integer', description: 'The line in the old file.' },
      old_path: { type: 'string', description: 'The old file path, for a renamed file.' },
      body: BODY_PROP,
    },
    ['head_sha', 'file', 'body'],
  ),
  actionTool('post_mr_comment', 'Post a comment on the merge request.', { body: BODY_PROP }, ['body']),
  actionTool(
    'retry_job',
    'Retry a failed pipeline job.',
    { job: { type: 'integer', description: 'The GitLab job id.' } },
    ['job'],
  ),
  actionTool('rebase_mr', 'Ask GitLab to rebase the merge request.', {}),
];

export const MCP_TOOLS: readonly McpToolDef[] = [...TASK_TOOLS, ...RUN_TOOLS];
