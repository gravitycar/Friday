import type { OutwardAction } from '../api/contract.js';
import {
  GitLabError,
  GitLabHttpError,
  GitLabNetworkError,
  GitLabRefusedError,
  GitLabResponseError,
} from '../gitlab/errors.js';
import type { GitLabClient } from '../gitlab/client.js';
import { jobDefinition } from '../jobs/registry.js';
import type { Logger } from '../log.js';
import { loadEngineSettings, repoFor, type EngineSettingsFile } from '../settings/engine-settings.js';
import { UnknownRepoError } from '../jobs/errors.js';
import { isClosed, type ActionRow, type Store } from '../store/index.js';
import { ActionRefusal, JobModeUnavailableError, MalformedActionRequestError } from './errors.js';
import { GITLAB_HANDLERS } from './gitlab-actions.js';
import { JobFileModeSource, type ModeSource } from './mode-source.js';
import { cutTarget, parseMrRef, sameMrRef } from './refs.js';
import {
  OUTWARD_ACTIONS,
  type ActionHandler,
  type ActionOutcome,
  type BaseRequest,
  type GateContext,
  type HandlerEnv,
  type JobActionChecks,
  type PreparedAction,
} from './types.js';

export interface ActionGateDeps {
  store: Store;
  gitlab: GitLabClient;
  modes: ModeSource;
  settings?: () => Promise<EngineSettingsFile>;
  handlers?: Partial<Record<'push_branch' | 'force_push_branch', ActionHandler>>;
  checks?: JobActionChecks;
  log?: Logger;
}

function isOutwardAction(v: unknown): v is OutwardAction {
  return typeof v === 'string' && (OUTWARD_ACTIONS as readonly string[]).includes(v);
}

const MAX_DETAIL_CHARS = 100_000;

function capDetail(detail: string | null): string | null {
  return detail === null || detail.length <= MAX_DETAIL_CHARS ? detail : `${detail.slice(0, MAX_DETAIL_CHARS - 1)}…`;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class ActionGate {
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly settings: () => Promise<EngineSettingsFile>;

  constructor(private readonly deps: ActionGateDeps) {
    this.settings = deps.settings ?? (() => loadEngineSettings());
  }

  request(ctx: GateContext, raw: unknown): Promise<ActionOutcome> {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return Promise.reject(new MalformedActionRequestError('request', 'must be an object'));
    }
    const fields = raw as Readonly<Record<string, unknown>>;
    if (!isOutwardAction(fields['action'])) {
      return Promise.reject(new MalformedActionRequestError('action', 'is not an outward action name'));
    }
    const action = fields['action'];
    const previous = this.chains.get(ctx.task) ?? Promise.resolve();
    const next = previous.then(
      () => this.run(ctx, action, fields),
      () => this.run(ctx, action, fields),
    );
    const tail = next.catch(() => undefined);
    this.chains.set(ctx.task, tail);
    void tail.then(() => {
      if (this.chains.get(ctx.task) === tail) this.chains.delete(ctx.task);
    });
    return next;
  }

  history(task: string): ActionRow[] {
    return this.deps.store.actions.forTask(task);
  }

  private handlerFor(action: OutwardAction): ActionHandler | undefined {
    if (action === 'push_branch' || action === 'force_push_branch') return this.deps.handlers?.[action];
    return GITLAB_HANDLERS[action];
  }

  private async run(
    ctx: GateContext,
    action: OutwardAction,
    raw: Readonly<Record<string, unknown>>,
  ): Promise<ActionOutcome> {
    const { store } = this.deps;
    const task = store.tasks.get(ctx.task);
    const rawRef = typeof raw['ref'] === 'string' && raw['ref'] !== '' ? cutTarget(raw['ref']) : '(no ref)';
    let target = rawRef;
    let scope: string | null = null;

    const refuse = (reason: string): ActionOutcome => {
      store.actions.record({
        task: ctx.task,
        run_id: ctx.runId,
        action,
        target,
        scope,
        result: 'refused',
        reason,
      });
      this.deps.log?.warn(`action refused ${action} ${target} task "${task.name}"`, { reason });
      return { action, result: 'refused', target, reason, detail: null };
    };

    if (ctx.runId !== null && !store.runs.forTask(ctx.task).some((r) => r.id === ctx.runId)) {
      return refuse('this run does not belong to the task');
    }
    if (isClosed(task.status)) return refuse('the task is closed');
    if (!jobDefinition(task.job).outwardActions.includes(action)) {
      return refuse(`${action} is not an action of the ${task.job} job`);
    }
    if (action === 'force_push_branch' && task.job !== 'rebases') {
      return refuse('force_push_branch is only for rebase tasks');
    }
    const handler = this.handlerFor(action);
    if (!handler) return refuse(`${action} is not available`);

    let req: BaseRequest;
    try {
      req = handler.parse(raw);
    } catch (err) {
      if (err instanceof ActionRefusal) return refuse(err.reason);
      throw err;
    }
    target = cutTarget(handler.target(req));

    if (!sameMrRef(req.ref, task.ref)) return refuse(`target ${req.ref} is not this task's ref ${task.ref}`);

    const parsed = parseMrRef(req.ref);
    try {
      repoFor(await this.settings(), (parsed as NonNullable<typeof parsed>).project);
    } catch (err) {
      if (err instanceof UnknownRepoError) {
        return refuse(`${(parsed as NonNullable<typeof parsed>).project} is not a configured repo`);
      }
      throw err;
    }

    let mode;
    try {
      mode = await this.deps.modes.modeFor(task.job);
    } catch (err) {
      if (err instanceof JobModeUnavailableError) return refuse(`job settings are unreadable: ${err.message}`);
      throw err;
    }
    if (ctx.runMode === 'dry-run') mode = 'dry-run' as const;

    const env: HandlerEnv = {
      task,
      ctx,
      reader: this.deps.gitlab.reader(),
      client: this.deps.gitlab,
      store,
      mode,
    };

    let prepared: PreparedAction;
    try {
      prepared = await handler.prepare(req, env);
    } catch (err) {
      if (err instanceof ActionRefusal) return refuse(err.reason);
      if (err instanceof GitLabError) return refuse(`could not check the target: ${err.message}`);
      throw err;
    }
    target = cutTarget(prepared.target);
    scope = prepared.scope;

    const check = this.deps.checks?.[task.job]?.[action];
    if (check) {
      const reason = await check(req, prepared, env);
      if (reason !== null) return refuse(reason);
    }

    const done = (result: 'done' | 'would', detail: ActionOutcome['detail']): ActionOutcome => {
      store.actions.record({
        task: ctx.task,
        run_id: ctx.runId,
        action,
        target,
        scope,
        result,
        detail: capDetail(prepared.detail),
      });
      this.deps.log?.info(`action ${result} ${action} ${target} task "${task.name}"`);
      return { action, result, target, reason: null, detail };
    };

    if (mode === 'dry-run') return done('would', null);

    let detail: ActionOutcome['detail'];
    try {
      detail = await prepared.perform();
    } catch (err) {
      if (err instanceof GitLabError) {
        const maybeApplied =
          (err instanceof GitLabHttpError && err.status >= 500) ||
          err instanceof GitLabNetworkError ||
          err instanceof GitLabResponseError;
        if (err instanceof GitLabRefusedError) this.deps.log?.error('gitlab write guard refused an action', { action });
        return refuse(`GitLab error: ${err.message}${maybeApplied ? '; it may have been applied' : ''}`);
      }
      refuse(`engine error: ${errorMessage(err)}`);
      throw err;
    }
    return done('done', detail);
  }
}

export function createActionGate(deps: Omit<ActionGateDeps, 'modes'> & { modes?: ModeSource }): ActionGate {
  const modes = deps.modes ?? new JobFileModeSource(deps.settings ? { settings: deps.settings } : {});
  return new ActionGate({ ...deps, modes });
}
