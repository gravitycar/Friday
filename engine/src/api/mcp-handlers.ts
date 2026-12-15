import type { ActionGate } from '../actions/gate.js';
import type { GitLabReader, Query } from '../gitlab/client.js';
import { splitApiPath } from '../gitlab/transport.js';
import { jobDefinition } from '../jobs/registry.js';
import type { JobLibrary } from '../jobs/library.js';
import { InvalidFixRequestError } from '../jobs/mr-comments/fix-child.js';
import type { Logger } from '../log.js';
import type { RunQueue } from '../queue/queue.js';
import type { RunBinding, RunBindings } from '../runs/bindings.js';
import { OPEN_STATUSES } from '../store/index.js';
import type { Store, TaskRecord } from '../store/index.js';
import type {
  JobKey,
  McpFixRequest,
  McpGitLabAction,
  McpMethodName,
  McpSession,
  McpTaskStatusFilter,
  TaskStatus,
} from './contract.js';
import { ApiRefusal } from './errors.js';
import {
  checkGitLabReadPath,
  hasFormatKey,
  isTextEndpoint,
  stripTokenFields,
  stripTokenFieldsFromText,
} from './mcp-paths.js';
import { toMcpTask, toMcpTaskDetail } from './mcp-views.js';
import type { Handlers } from './server.js';
import type { ViewDeps } from './views.js';

export type FixRequestHandler = (task: TaskRecord, fix: McpFixRequest) => TaskRecord;

export interface McpDeps {
  store: Store;
  jobs: JobLibrary;
  bindings: RunBindings;
  gate: Pick<ActionGate, 'request'>;
  gitlab: GitLabReader;
  queue: Pick<RunQueue, 'wake' | 'stopTasks'>;
  log: Logger;
  checkout: () => string | null;
  fixRequests?: Partial<Record<JobKey, FixRequestHandler>>;
}

export type Caller = { kind: 'mike' } | { kind: 'run'; token: string; binding: RunBinding; task: TaskRecord };

export const MAX_READ_BYTES = 1_048_576;
export const DEFAULT_LIST_LIMIT = 20;
const MAX_ANSWER_JSON_BYTES = 3 * 1_048_576;
const DEFAULT_MAX_PAGES = 5;
const MCP_GITLAB_ACTIONS: readonly McpGitLabAction[] = [
  'reply_to_thread',
  'resolve_thread',
  'award_emoji',
  'post_review_note',
  'post_mr_comment',
  'retry_job',
  'rebase_mr',
];

const RUN_ENDED_TEXT = 'This Friday run has ended, so its Friday tools no longer work.';

function isMcpGitLabAction(a: string): a is McpGitLabAction {
  return (MCP_GITLAB_ACTIONS as readonly string[]).includes(a);
}

export function resolveCaller(d: Pick<McpDeps, 'store' | 'bindings'>, binding: string | undefined): Caller {
  if (binding === undefined) return { kind: 'mike' };
  const found = d.bindings.resolve(binding);
  if (found === undefined) throw new ApiRefusal('not_allowed', RUN_ENDED_TEXT);
  return { kind: 'run', token: binding, binding: found, task: d.store.tasks.get(found.task) };
}

function bindingOf(request: unknown): string | undefined {
  const value = (request as { binding?: unknown }).binding;
  return typeof value === 'string' ? value : undefined;
}

function lastLines(text: string): { text: string; truncated: boolean } {
  const buf = Buffer.from(text);
  if (buf.length <= MAX_READ_BYTES && Buffer.byteLength(JSON.stringify(text)) <= MAX_ANSWER_JSON_BYTES) {
    return { text, truncated: false };
  }
  let keep = Math.min(buf.length, MAX_READ_BYTES);
  for (;;) {
    let start = buf.length - keep;
    if (start > 0 && buf[start - 1] !== 0x0a) {
      const newline = buf.indexOf(0x0a, start);
      if (newline !== -1) start = newline + 1;
    }
    const cut = buf.subarray(start).toString('utf8');
    if (Buffer.byteLength(JSON.stringify(cut)) <= MAX_ANSWER_JSON_BYTES || keep <= 1024) {
      return { text: cut, truncated: true };
    }
    keep = Math.floor(keep / 2);
  }
}

export function createMcpHandlers(d: McpDeps): Pick<Handlers, McpMethodName> {
  const { store, queue } = d;
  const views: ViewDeps = { store, jobs: d.jobs, checkout: d.checkout };

  const byName = (name: string): TaskRecord => {
    const open = store.tasks.findByName(name, { openOnly: true });
    if (open.length === 1) return open[0] as TaskRecord;
    if (open.length > 1) {
      throw new ApiRefusal(
        'invalid_value',
        `${open.length} open tasks are named "${name}". Use the full name of one task.`,
        'task',
      );
    }
    const any = store.tasks.findByName(name)[0];
    if (any === undefined) throw new ApiRefusal('not_found', `Friday has no task named "${name}".`);
    return any;
  };

  const requireName = (name: string | undefined): string => {
    if (name === undefined) throw new ApiRefusal('invalid_value', 'task is required.', 'task');
    return name;
  };

  const family = (task: TaskRecord): TaskRecord[] => {
    const parent = task.parent_handle === null ? undefined : store.tasks.find(task.parent_handle);
    return [task, ...(parent === undefined ? [] : [parent]), ...store.tasks.children(task.handle)];
  };

  const isBoundName = (caller: Extract<Caller, { kind: 'run' }>, name: string | undefined): boolean =>
    name === undefined || name.toLowerCase() === caller.task.name.toLowerCase();

  const boundTarget = (caller: Caller, name: string | undefined): TaskRecord => {
    if (caller.kind === 'mike') return byName(requireName(name));
    if (!isBoundName(caller, name)) {
      throw new ApiRefusal('not_allowed', `This run can only change its own task, ${caller.task.name}.`);
    }
    return store.tasks.get(caller.task.handle);
  };

  const needsMe = (t: TaskRecord): boolean => t.status === 'needs feedback' || store.tasks.isAwaitingApproval(t);

  const filterStatuses = (filter: McpTaskStatusFilter | undefined): readonly TaskStatus[] | undefined => {
    if (filter === undefined) return undefined;
    if (filter === 'open') return OPEN_STATUSES;
    return [filter as TaskStatus];
  };

  const caller = (call: { request: unknown }): Caller => resolveCaller(d, bindingOf(call.request));

  const stopClosed = (handles: readonly string[]): void => {
    if (handles.length > 0) queue.stopTasks(handles, 'cancelled');
  };

  return {
    'mcp.session': (_params, call) => {
      const who = caller(call);
      const result: McpSession =
        who.kind === 'mike'
          ? { bound: false, task: null, job: null, mode: null, actions: [] }
          : {
              bound: true,
              task: who.task.name,
              job: who.task.job,
              mode: who.binding.runMode,
              actions: jobDefinition(who.task.job).outwardActions.filter(isMcpGitLabAction),
            };
      return Promise.resolve(result);
    },

    'mcp.createTask': (params, call) => {
      const who = caller(call);
      const host = params.host ?? 'mac';
      if (jobDefinition('ad-hoc').hosts[host] === undefined) {
        throw new ApiRefusal('not_allowed', `Ad-hoc tasks cannot run on ${host}.`, 'host');
      }
      const task = store.tasks.create({
        job: 'ad-hoc',
        ref: params.ref,
        subject: params.subject,
        ...(params.description === undefined ? {} : { description: params.description }),
        prompt: params.prompt,
        created_by: who.kind === 'run' ? 'agent' : 'mike',
        run_host: host,
      });
      d.log.info('task created', { name: task.name, created_by: task.created_by });
      if (who.kind === 'mike') queue.wake();
      return Promise.resolve(toMcpTask(views, task));
    },

    'mcp.listTasks': (params, call) => {
      const who = caller(call);
      const limit = params.limit ?? DEFAULT_LIST_LIMIT;
      const search = (params.search ?? '').trim().toLowerCase();
      let found: TaskRecord[];
      if (who.kind === 'mike' && params.status !== 'needs me') {
        found = store.tasks.listMatching({
          statuses: filterStatuses(params.status),
          search,
          limit: limit + 1,
        });
      } else {
        const pool = who.kind === 'mike' ? store.tasks.listNeedsMe() : family(who.task);
        const statuses = params.status === 'needs me' ? undefined : filterStatuses(params.status);
        found = pool
          .filter((t) => (params.status === 'needs me' ? needsMe(t) : true))
          .filter((t) => statuses === undefined || statuses.includes(t.status))
          .filter((t) => search === '' || t.name.toLowerCase().includes(search))
          .sort((a, b) => (a.updated_at === b.updated_at ? 0 : a.updated_at < b.updated_at ? 1 : -1))
          .slice(0, limit + 1);
      }
      const more = found.length > limit;
      return Promise.resolve({ tasks: found.slice(0, limit).map((t) => toMcpTask(views, t)), more });
    },

    'mcp.getTask': (params, call) => {
      const who = caller(call);
      if (who.kind === 'mike') {
        return Promise.resolve(toMcpTaskDetail(views, byName(requireName(params.task))));
      }
      const visible = new Set(family(who.task).map((t) => t.handle));
      if (isBoundName(who, params.task)) {
        return Promise.resolve(toMcpTaskDetail(views, store.tasks.get(who.task.handle), visible));
      }
      const name = requireName(params.task).toLowerCase();
      const mine = family(who.task).filter((t) => t.name.toLowerCase() === name);
      const pick = mine.find((t) => t.closed_at === null) ?? mine[0];
      if (pick !== undefined) return Promise.resolve(toMcpTaskDetail(views, store.tasks.get(pick.handle), visible));
      throw new ApiRefusal('not_allowed', 'This run can only read its own task, its parent and its children.');
    },

    'mcp.addNote': (params, call) => {
      const target = boundTarget(caller(call), params.task);
      return Promise.resolve(toMcpTask(views, store.tasks.appendNote(target.handle, params.text)));
    },

    'mcp.finishTask': (params, call) => {
      const who = caller(call);
      const target = boundTarget(who, params.task);
      if (who.kind === 'run') {
        if (who.binding.reported) throw new ApiRefusal('not_allowed', 'This run already reported with finish_task.');
        if (params.status === 'done') {
          throw new ApiRefusal('invalid_value', 'A run finishes with done-auto or needs feedback.', 'status');
        }
      }
      let fixChild: TaskRecord | null = null;
      if (params.fix !== undefined) {
        if (who.kind === 'mike') throw new ApiRefusal('not_allowed', "fix is only for Friday's runs.");
        const handler = d.fixRequests?.[target.job];
        if (handler === undefined) {
          throw new ApiRefusal('invalid_value', `The ${target.job} job has no fix tasks.`, 'fix');
        }
        try {
          fixChild = handler(target, params.fix);
        } catch (err) {
          if (err instanceof InvalidFixRequestError) throw new ApiRefusal('invalid_value', err.message, 'fix');
          throw err;
        }
      }
      let waiting = false;
      let closed: string[] = [];
      if (params.status === 'needs feedback') {
        store.tasks.escalate(target.handle, params.notes);
      } else {
        const final = who.kind === 'run' ? 'done-auto' : 'done';
        const res = store.tasks.close(target.handle, final, { note: params.notes, whenChildrenOpen: 'wait' });
        waiting = res.waiting;
        closed = res.changes.filter((c) => c.task.closed_at !== null).map((c) => c.task.handle);
      }
      if (who.kind === 'run') {
        d.bindings.markReported(who.token, params.notes);
        closed = closed.filter((h) => h !== who.task.handle);
      }
      stopClosed(closed);
      if (fixChild !== null) queue.wake();
      return Promise.resolve({
        task: toMcpTask(views, store.tasks.get(target.handle)),
        waiting_for_children: waiting,
        ...(fixChild === null ? {} : { fix_task: fixChild.name }),
      });
    },

    'mcp.gitlabRead': async (params, call) => {
      if (caller(call).kind === 'mike') {
        throw new ApiRefusal('not_allowed', "gitlab_read is for Friday's runs.");
      }
      const split = splitApiPath(params.path);
      const refused = checkGitLabReadPath(params.path);
      if (refused !== null) throw new ApiRefusal('not_allowed', refused, 'path');
      if (hasFormatKey(params.query, split.query)) {
        throw new ApiRefusal('not_allowed', 'gitlab_read does not accept a format query key.', 'query');
      }
      const query: Query = params.query ?? {};
      if (params.as_text === true) {
        if (!isTextEndpoint(params.path)) {
          throw new ApiRefusal(
            'not_allowed',
            'as_text is only for job traces (jobs/<id>/trace) and raw repository files (repository/files/<path>/raw).',
            'as_text',
          );
        }
        const text = await d.gitlab.getText(params.path, query);
        const cut = lastLines(stripTokenFieldsFromText(text));
        return { data: cut.text, truncated: cut.truncated };
      }
      const raw: unknown =
        params.all_pages === true
          ? await d.gitlab.getAll(params.path, query, { maxPages: params.max_pages ?? DEFAULT_MAX_PAGES })
          : await d.gitlab.get(params.path, query);
      const data = stripTokenFields(raw);
      if (Buffer.byteLength(JSON.stringify(data) ?? 'null') > MAX_READ_BYTES) {
        throw new ApiRefusal(
          'invalid_value',
          'The answer is larger than 1 MiB. Ask for fewer items with per_page, page or fewer pages.',
          'path',
        );
      }
      return { data, truncated: false };
    },

    'mcp.action': async (params, call) => {
      const who = caller(call);
      if (who.kind === 'mike') {
        throw new ApiRefusal('not_allowed', "Outward actions are only for Friday's runs.");
      }
      const raw = { ...params.request, action: params.action, ref: params.request['ref'] ?? who.task.ref };
      return d.gate.request(d.bindings.toGateContext(who.binding), raw);
    },
  };
}
