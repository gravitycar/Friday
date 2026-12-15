import { EngineSettingsError, JobFileInvalidError } from '../jobs/errors.js';
import { checkJobField, setJobField } from '../jobs/job-writer.js';
import type { JobLibrary } from '../jobs/library.js';
import type { ActionGate } from '../actions/gate.js';
import type { GitLabReader } from '../gitlab/client.js';
import type { Logger } from '../log.js';
import type { EngineControls } from '../queue/controls.js';
import type { RunQueue } from '../queue/queue.js';
import type { Clock } from '../scheduler/types.js';
import type { EngineSettingsCache } from '../settings-cache.js';
import {
  loadEngineSettings,
  resolvedCheckout,
  toEngineSettingsView,
  updateEngineSetting,
} from '../settings/engine-settings.js';
import type { RunBindings } from '../runs/bindings.js';
import type { Store, TaskChange, TaskRecord } from '../store/index.js';
import { ENGINE_VERSION } from '../version.js';
import type { WorkFolders } from '../workspace/work-folders.js';
import { engineSettingsPath } from '../paths.js';
import {
  API_VERSION,
  type EngineStatus,
  type ItemAction,
  type JobFieldChange,
  type JobKey,
  type TaskRow,
} from './contract.js';
import { ApiRefusal, jobFileProblemsText } from './errors.js';
import { createMcpHandlers, type FixRequestHandler } from './mcp-handlers.js';
import { buildResumeCommand, DEFAULT_BARTLEBY_TARGET, type BartlebyResumeTarget } from './resume.js';
import type { Handlers } from './server.js';
import { allJobViews, toJobView, toTaskDetail, toTaskRow, toNextRuns, handledRange, type ViewDeps } from './views.js';

export interface ApiDeps {
  store: Store;
  jobs: JobLibrary;
  settings: EngineSettingsCache;
  clock: Clock;
  log: Logger;
  queue: Pick<RunQueue, 'wake' | 'stopTasks'>;
  controls: Pick<EngineControls, 'view' | 'pause' | 'resume' | 'stop'>;
  folders: Pick<WorkFolders, 'exists'>;
  bindings: RunBindings;
  gate: Pick<ActionGate, 'request'>;
  gitlab: GitLabReader;
  fixRequests?: Partial<Record<JobKey, FixRequestHandler>>;
  settingsFile?: string;
  bartleby?: BartlebyResumeTarget;
  bartlebyFolderExists?: (folder: string) => Promise<boolean>;
}

const REMOVED_FOLDER_TEXT = "This run's folder was removed 7 days after the task closed.";

const REFUSAL_TEXT: Record<'done' | 'dismiss' | 'approve', string> = {
  done: 'Only an item that needs you can be marked Done.',
  dismiss: 'Only an item that needs you can be dismissed.',
  approve: 'Only a task an agent created can be approved, and only once.',
};

export function createHandlers(deps: ApiDeps): Handlers {
  const { store, jobs, settings, clock, queue, controls } = deps;
  const settingsFile = deps.settingsFile ?? engineSettingsPath();

  const currentCheckout = (): string | null => {
    try {
      return resolvedCheckout(settings.current());
    } catch {
      return null;
    }
  };
  const views: ViewDeps = { store, jobs, checkout: currentCheckout };

  const requireCheckout = (): string => {
    const checkout = currentCheckout();
    if (checkout === null) {
      throw new ApiRefusal('engine_error', 'Friday cannot read its settings file, so it cannot find the job folders.');
    }
    return checkout;
  };

  const status = (): EngineStatus => ({
    api_version: API_VERSION,
    engine_version: ENGINE_VERSION,
    ...controls.view(),
    needs_me_count: store.tasks.listNeedsMe().length,
  });

  const requireAction = (handle: string, action: ItemAction): { task: TaskRecord; row: TaskRow } => {
    const task = store.tasks.get(handle);
    const row = toTaskRow(views, task);
    if (!row.actions.includes(action)) {
      const text =
        action === 'done' && row.status === 'needs feedback'
          ? `${row.name} still has open child tasks.`
          : action === 'resume'
            ? 'This task has no session to resume.'
            : action === 'done' || action === 'dismiss' || action === 'approve'
              ? REFUSAL_TEXT[action]
              : 'That action is not available for this task.';
      throw new ApiRefusal('not_allowed', text);
    }
    return { task, row };
  };

  const stopClosed = (changes: readonly TaskChange[]): void => {
    const closed = changes.filter((c) => c.task.closed_at !== null).map((c) => c.task.handle);
    if (closed.length > 0) queue.stopTasks(closed, 'cancelled');
  };

  const fresh = (handle: string): TaskRow => toTaskRow(views, store.tasks.get(handle));

  const withJobField = async <T>(change: JobFieldChange, run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (err) {
      if (err instanceof JobFileInvalidError) {
        throw new ApiRefusal('invalid_value', jobFileProblemsText(err), err.problems[0]?.field ?? change.field);
      }
      throw err;
    }
  };

  const mcp = createMcpHandlers({
    store,
    jobs,
    bindings: deps.bindings,
    gate: deps.gate,
    gitlab: deps.gitlab,
    queue,
    log: deps.log,
    checkout: currentCheckout,
    ...(deps.fixRequests === undefined ? {} : { fixRequests: deps.fixRequests }),
  });

  return {
    ...mcp,
    'engine.status': () => Promise.resolve(status()),
    'engine.pause': () => {
      controls.pause();
      return Promise.resolve(status());
    },
    'engine.resume': () => {
      controls.resume();
      return Promise.resolve(status());
    },
    'engine.stop': async () => {
      await controls.stop();
      return status();
    },
    'tasks.needsMe': () => Promise.resolve({ items: store.tasks.listNeedsMe().map((t) => toTaskRow(views, t)) }),
    'tasks.handled': (params) => {
      const range = handledRange(params, clock.now());
      return Promise.resolve({ ...range, items: store.tasks.listHandled(range).map((t) => toTaskRow(views, t)) });
    },
    'tasks.get': (params) => Promise.resolve(toTaskDetail(views, store.tasks.get(params.task))),
    'tasks.done': (params) => {
      requireAction(params.task, 'done');
      const res = store.tasks.close(params.task, 'done');
      stopClosed(res.changes);
      return Promise.resolve(fresh(params.task));
    },
    'tasks.dismiss': (params) => {
      requireAction(params.task, 'dismiss');
      const res = store.tasks.cancel(params.task, 'Dismissed by Mike.');
      stopClosed(res.changes);
      return Promise.resolve(fresh(params.task));
    },
    'tasks.approve': (params) => {
      requireAction(params.task, 'approve');
      store.tasks.approve(params.task);
      queue.wake();
      return Promise.resolve(fresh(params.task));
    },
    'tasks.resumeCommand': async (params) => {
      const { task } = requireAction(params.task, 'resume');
      const run = [...store.runs.forTask(task.handle)].reverse().find((r) => r.session_id !== null);
      if (run === undefined) throw new ApiRefusal('not_allowed', 'This task has no session to resume.');
      if (run.host === 'mac') {
        if (!(await deps.folders.exists(run.folder))) throw new ApiRefusal('not_allowed', REMOVED_FOLDER_TEXT);
      } else if (deps.bartlebyFolderExists !== undefined && !(await deps.bartlebyFolderExists(run.folder))) {
        throw new ApiRefusal('not_allowed', REMOVED_FOLDER_TEXT);
      }
      return buildResumeCommand(run, task.handle, deps.bartleby ?? DEFAULT_BARTLEBY_TARGET);
    },
    'jobs.list': () => Promise.resolve({ jobs: allJobViews(views, clock.now()) }),
    'jobs.checkField': (params) =>
      withJobField(params, async () => {
        const r = await checkJobField(requireCheckout(), params, clock.now());
        return { next_runs: toNextRuns(r.next_runs) };
      }),
    'jobs.setField': (params) =>
      withJobField(params, async () => {
        const now = clock.now();
        await setJobField(requireCheckout(), params, now);
        await jobs.reload(params.job);
        return toJobView(views, params.job, now);
      }),
    'settings.get': async () => {
      try {
        return toEngineSettingsView(await loadEngineSettings(settingsFile));
      } catch (err) {
        if (err instanceof EngineSettingsError) {
          throw new ApiRefusal(
            'engine_error',
            `settings.json is invalid at ${err.field === '' ? 'the top level' : err.field}: ${err.message}`,
          );
        }
        throw err;
      }
    },
    'settings.set': async (params) => {
      let file;
      try {
        file = await updateEngineSetting(params, settingsFile);
      } catch (err) {
        if (err instanceof EngineSettingsError) throw new ApiRefusal('invalid_value', err.message, params.field);
        throw err;
      }
      await settings.refresh();
      if (params.field === 'checkout_path') await jobs.refresh();
      return toEngineSettingsView(file);
    },
  };
}
