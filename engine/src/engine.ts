import type { Host } from './api/contract.js';
import { createHandlers } from './api/handlers.js';
import type { BartlebyResumeTarget } from './api/resume.js';
import { ApiServer } from './api/server.js';
import { createActionGate } from './actions/gate.js';
import type { ActionGate } from './actions/gate.js';
import { KeychainTokenStore } from './credentials/tokens.js';
import type { TokenStore } from './credentials/tokens.js';
import { acquireEngineLock } from './engine-lock.js';
import { createGitLabClient } from './gitlab/client.js';
import type { GitLabClient } from './gitlab/client.js';
import { LiveJobModeSource } from './jobs/live-mode-source.js';
import { JobLibrary } from './jobs/library.js';
import { mrCommentsChecks } from './jobs/mr-comments/checks.js';
import { createFixChild } from './jobs/mr-comments/fix-child.js';
import { mrCommentsFinishHook } from './jobs/mr-comments/finish-hook.js';
import { rebasesChecks } from './jobs/rebases/checks.js';
import { rebasesFinishHook } from './jobs/rebases/finish-hook.js';
import { pipelinesRetryCheck } from './jobs/pipelines/retry-limit.js';
import { BartlebyCloneKeeper, CLONE_SWEEP_MS } from './bartleby/clones.js';
import type { HandbackProcessor } from './bartleby/handback.js';
import { BartlebyHost } from './bartleby/host.js';
import { BARTLEBY_USERS } from './bartleby/layout.js';
import { BartlebyRunLauncher } from './bartleby/launcher.js';
import { BartlebyRemote, type BartlebyRemoteApi } from './bartleby/remote.js';
import {
  createHandbackProcessor,
  createPushHandlers,
  pruneBundleRefs,
  StagedBundles,
  type FinishHooks,
} from './handback/index.js';
import { createLogger } from './log.js';
import { EngineControls } from './queue/controls.js';
import { reviewsChecks } from './jobs/reviews/checks.js';
import { reviewsRunHook } from './jobs/reviews/run-hook.js';
import { findReviewerSkill } from './jobs/reviews/reviewer-skill.js';
import { resolveReviewerTools } from './jobs/reviews/tools.js';
import { MacHost, resolveClaudeBin } from './queue/mac-host.js';
import { RunQueue } from './queue/queue.js';
import type { OrphanDeps } from './queue/orphans.js';
import { realOrphanDeps } from './runs/orphan-ps.js';
import { recoverInterruptedRuns } from './queue/recovery.js';
import type { HostLauncher } from './queue/types.js';
import { RunBindings } from './runs/bindings.js';
import { defaultMcpLaunch } from './mcp/launch.js';
import { MacRunLauncher, sweepRunFiles } from './runs/launcher.js';
import type { McpLaunch } from './runs/mcp-config.js';
import type { Logger } from './log.js';
import { CycleFailureItems } from './scheduler/failure-items.js';
import { MikeIdentity } from './scheduler/identity.js';
import { PRECHECKS } from './scheduler/prechecks.js';
import { Scheduler } from './scheduler/scheduler.js';
import { repeat, systemClock } from './scheduler/clock.js';
import type { Clock, PrecheckTable } from './scheduler/types.js';
import { EngineSettingsCache } from './settings-cache.js';
import type { EngineSettingsFile } from './settings/engine-settings.js';
import { openStore } from './store/index.js';
import type { Store } from './store/index.js';
import { createWorkspace } from './workspace/index.js';
import type { Workspace } from './workspace/index.js';

export const SWEEP_INTERVAL_MS = 60 * 60_000;

export interface EngineContext {
  log: Logger;
  clock: Clock;
  store: Store;
  tokens: TokenStore;
  gitlab: GitLabClient;
  settings: EngineSettingsCache;
  jobs: JobLibrary;
  workspace: Workspace;
  workspaceProblem: string | null;
  gate: ActionGate;
  identity: MikeIdentity;
  scheduler: Scheduler;
  bindings: RunBindings;
  queue: RunQueue;
  controls: EngineControls;
  api: ApiServer | null;
}

export interface EngineOptions {
  log?: Logger;
  clock?: Clock;
  store?: Store;
  tokens?: TokenStore;
  gitlab?: GitLabClient;
  settingsLoader?: () => Promise<EngineSettingsFile>;
  prechecks?: PrecheckTable;
  lockFile?: string;
  jobPollMs?: number;
  claudeBin?: string | null;
  mcpLaunch?: McpLaunch | null;
  launchers?: Partial<Record<Host, HostLauncher>>;
  bartlebyRemote?: BartlebyRemoteApi;
  orphans?: OrphanDeps;
  handback?: HandbackProcessor;
  finishHooks?: FinishHooks;
  api?: { socketPath?: string; bartleby?: BartlebyResumeTarget } | false;
}

export interface EngineHandle {
  context: EngineContext;
  stop(reason?: string): Promise<void>;
}

type Step = () => void | Promise<void>;

export async function startEngine(opts: EngineOptions = {}): Promise<EngineHandle> {
  const lock = acquireEngineLock(opts.lockFile);
  const undo: { name: string; run: Step }[] = [{ name: 'release the engine lock', run: () => lock.release() }];
  const stopController = new AbortController();
  const log = opts.log ?? createLogger({ name: 'engine' });
  let stopping: Promise<void> | null = null;
  const stopAll = (reason: string): Promise<void> => {
    stopping ??= (async () => {
      log.info('engine stopping', { reason });
      stopController.abort(new Error('shutdown'));
      for (const step of [...undo].reverse()) {
        try {
          await step.run();
        } catch (err) {
          log.error('engine shutdown step failed', { step: step.name, error: err });
        }
      }
    })();
    return stopping;
  };
  try {
    if (opts.log === undefined) undo.push({ name: 'close the log', run: () => log.close() });
    log.info('engine starting', { pid: process.pid });
    const keepAlive = setInterval(() => undefined, 2 ** 30);
    undo.push({ name: 'release the keep-alive timer', run: () => clearInterval(keepAlive) });
    const clock = opts.clock ?? systemClock;
    const store = opts.store ?? openStore();
    undo.push({ name: 'close the store', run: () => store.close() });
    const tokens = opts.tokens ?? new KeychainTokenStore();
    const gitlab = opts.gitlab ?? createGitLabClient({ tokens, logger: log.child('gitlab') });
    const settings = new EngineSettingsCache({ load: opts.settingsLoader, log: log.child('settings') });
    await settings.refresh();

    const jobs = new JobLibrary({
      store,
      log: log.child('jobs'),
      pollMs: opts.jobPollMs,
      ...(opts.settingsLoader === undefined ? {} : { settings: opts.settingsLoader }),
    });
    await jobs.start();
    undo.push({ name: 'stop the job library', run: () => jobs.stop() });

    const workspace = createWorkspace({
      settings: () => settings.current(),
      tokens,
      gitlab: gitlab.reader(),
      logger: log.child('workspace'),
    });
    let workspaceProblem: string | null = null;
    let sweeping: Promise<void> | null = null;
    try {
      await workspace.folders.init();
      const sweep = async (): Promise<void> => {
        try {
          const report = await workspace.folders.sweep((handle) => {
            const task = store.tasks.find(handle);
            return task === undefined ? undefined : { closedAt: task.closed_at };
          });
          log.info('work folder sweep finished', {
            removed: report.removed.length,
            kept: report.kept.length,
            failed: report.failed.length,
          });
          const pruned = await pruneBundleRefs(
            workspace.clones,
            (handle) => {
              const task = store.tasks.find(handle);
              return task === undefined ? undefined : { closedAt: task.closed_at };
            },
            clock.now(),
          );
          if (pruned.length > 0) log.info('bundle refs pruned', { refs: pruned });
        } catch (err) {
          log.error('work folder sweep failed', { error: err });
        }
      };
      sweeping = repeat(clock, SWEEP_INTERVAL_MS, sweep, stopController.signal);
      undo.push({ name: 'stop the work folder sweep', run: () => sweeping ?? undefined });
    } catch (err) {
      workspaceProblem = err instanceof Error ? err.message : String(err);
      log.error('work folders could not be prepared; no Mac task will run', { message: workspaceProblem });
    }

    const bundles = new StagedBundles();
    const push = createPushHandlers({
      clones: workspace.clones,
      bundles,
      settings: () => settings.current(),
      log: log.child('push'),
    });
    const gate = createActionGate({
      store,
      gitlab,
      modes: new LiveJobModeSource(jobs),
      log: log.child('actions'),
      handlers: push,
      checks: {
        pipelines: { retry_job: pipelinesRetryCheck(() => jobs.job('pipelines')) },
        'mr-comments': mrCommentsChecks,
        reviews: reviewsChecks,
        rebases: rebasesChecks,
      },
      ...(opts.settingsLoader === undefined ? {} : { settings: opts.settingsLoader }),
    });

    await sweepRunFiles();
    const recovered = await recoverInterruptedRuns(store, log.child('recovery'), opts.orphans ?? realOrphanDeps());
    const bindings = new RunBindings();
    const claudeBin = opts.claudeBin === undefined ? resolveClaudeBin() : opts.claudeBin;
    const mcpLaunch = opts.mcpLaunch === undefined ? defaultMcpLaunch() : opts.mcpLaunch;
    const macProblem = (): string | null => {
      if (workspaceProblem !== null) return workspaceProblem;
      if (claudeBin === null) return "Claude Code was not found on the engine's PATH.";
      if (mcpLaunch === null) return "Friday's MCP server command is not set up yet.";
      return null;
    };
    const macLauncher =
      claudeBin !== null && mcpLaunch !== null
        ? new MacRunLauncher({
            store,
            folders: workspace.folders,
            bindings,
            log: log.child('runs'),
            settings: () => settings.current(),
            claudeBin,
            mcpLaunch,
          })
        : null;
    let keeper: BartlebyCloneKeeper | null = null;
    let leftoverRemote: BartlebyRemoteApi | null = null;
    let launchers = opts.launchers;
    if (launchers === undefined || opts.bartlebyRemote !== undefined) {
      const remote =
        opts.bartlebyRemote ??
        new BartlebyRemote({ host: () => settings.current().bartleby.ssh_host, log: log.child('bartleby') });
      leftoverRemote = remote;
      const bartleby = new BartlebyHost({
        launcher: new BartlebyRunLauncher({
          store,
          remote,
          gitlab: gitlab.reader(),
          handback:
            opts.handback ??
            createHandbackProcessor({
              store,
              gate,
              bundles,
              hooks: {
                'mr-comments': mrCommentsFinishHook({ store, gate, log: log.child('mr-comments') }),
                rebases: rebasesFinishHook(),
                ...opts.finishHooks,
              },
            }),
          settings: () => settings.current(),
          log: log.child('bartleby-runs'),
        }),
        remote,
        store,
        clock,
        log: log.child('bartleby'),
      });
      keeper = new BartlebyCloneKeeper({ remote, host: bartleby, store, clock, log: log.child('bartleby-clones') });
      launchers =
        opts.launchers === undefined
          ? {
              mac: new MacHost({
                launcher: macLauncher,
                problem: macProblem,
                log: log.child('mac'),
                hooks: {
                  reviews: reviewsRunHook({
                    store,
                    log: log.child('reviews'),
                    findSkill: () => findReviewerSkill(),
                    tools: () => resolveReviewerTools(),
                    gitlab: gitlab.reader(),
                  }),
                },
              }),
              bartleby,
            }
          : { bartleby, ...opts.launchers };
      const sweepKeeper = keeper;
      const keepLoop = (async (): Promise<void> => {
        while (!stopController.signal.aborted) {
          await clock.sleep(CLONE_SWEEP_MS, stopController.signal);
          if (stopController.signal.aborted) break;
          await sweepKeeper.sweep();
        }
      })();
      undo.push({ name: 'stop the Bartleby clone sweep', run: () => keepLoop });
    }
    if (recovered.bartlebyInterrupted > 0 && leftoverRemote !== null) {
      leftoverRemote.stopAll().catch((e: unknown) => {
        log.child('recovery').warn('could not stop leftover Bartleby processes', { error: String(e) });
      });
    }
    const queue = new RunQueue({
      store,
      jobs,
      settings,
      clock,
      log: log.child('queue'),
      launchers,
    });
    const controls = new EngineControls({ store, queue, clock, log: log.child('controls') });
    queue.attachControls(controls);

    const identity = new MikeIdentity(gitlab.reader(), log.child('identity'));
    const failures = new CycleFailureItems(store, log.child('failures'));
    const scheduler = new Scheduler({
      store,
      gitlab: gitlab.reader(),
      gate,
      identity,
      settings,
      prechecks: opts.prechecks ?? PRECHECKS,
      failures,
      clock,
      log: log.child('scheduler'),
      jobs,
      onCycle: () => {
        queue.wake();
      },
    });
    scheduler.start();
    undo.push({ name: 'stop the scheduler', run: () => scheduler.stop() });
    queue.start();
    undo.push({ name: 'stop the run queue', run: () => queue.stop() });

    let api: ApiServer | null = null;
    if (opts.api !== false) {
      api = new ApiServer({
        handlers: createHandlers({
          store,
          jobs,
          settings,
          clock,
          log: log.child('api'),
          queue,
          controls,
          folders: workspace.folders,
          bindings,
          gate,
          gitlab: gitlab.reader(),
          fixRequests: { 'mr-comments': (task, fix) => createFixChild(store, task, fix) },
          ...(keeper === null ? {} : { bartlebyFolderExists: (p: string) => keeper.folderExists(p) }),
          ...(opts.api?.bartleby === undefined
            ? keeper === null
              ? {}
              : { bartleby: { sshHost: settings.current().bartleby.ssh_host, user: BARTLEBY_USERS.worker } }
            : { bartleby: opts.api.bartleby }),
        }),
        log: log.child('api'),
        ...(opts.api?.socketPath === undefined ? {} : { socketPath: opts.api.socketPath }),
      });
      const server = api;
      await server.start();
      const queueStep = undo.findIndex((s) => s.name === 'stop the run queue');
      undo.splice(queueStep, 0, { name: 'stop the api server', run: () => server.stop() });
    }

    const context: EngineContext = {
      log,
      clock,
      store,
      tokens,
      gitlab,
      settings,
      jobs,
      workspace,
      workspaceProblem,
      gate,
      identity,
      scheduler,
      bindings,
      queue,
      controls,
      api,
    };
    log.info('engine started');
    return { context, stop: (reason = 'stop requested') => stopAll(reason) };
  } catch (err) {
    await stopAll('start-up failed');
    throw err;
  }
}
