import type { Host } from '../api/contract.js';
import type { JobLibrary } from '../jobs/library.js';
import type { Logger } from '../log.js';
import type { StopReason } from '../runs/outcome.js';
import type { RunReport } from '../runs/launcher.js';
import { repeat } from '../scheduler/clock.js';
import type { Clock } from '../scheduler/types.js';
import type { EngineSettingsCache } from '../settings-cache.js';
import { ClosedTaskError } from '../store/errors.js';
import type { Store, TaskRecord } from '../store/index.js';
import type { EngineControls } from './controls.js';
import { routeTask } from './routing.js';
import { classifyStartError, HEAD_MOVED_DELAY_MS, START_FAILURE_LIMIT, TRANSIENT_DELAY_MS } from './start-errors.js';
import type { HostLauncher, QueueRunning } from './types.js';

export const QUEUE_TICK_MS = 5_000;
export const BARTLEBY_RUN_LIMIT = 1;
export const CLOSED_RUN_GRACE_MS = 2 * 60_000;

export interface RunQueueDeps {
  store: Store;
  jobs: JobLibrary;
  settings: EngineSettingsCache;
  clock: Clock;
  log: Logger;
  launchers: Partial<Record<Host, HostLauncher>>;
  controls?: EngineControls;
}

interface ActiveRun {
  host: Host;
  controller: AbortController;
  done: Promise<void>;
}

interface Deferral {
  until: Date;
  prompt: string;
}

const HOSTS: readonly Host[] = ['mac', 'bartleby'];

export class RunQueue {
  private controls: EngineControls | undefined;
  private readonly active = new Map<string, ActiveRun>();
  private readonly deferred = new Map<string, Deferral>();
  private readonly failures = new Map<string, number>();
  private readonly warned = new Set<string>();
  private readonly stopController = new AbortController();
  private pumping: Promise<void> | null = null;
  private again = false;
  private loop: Promise<void> | null = null;

  constructor(private readonly deps: RunQueueDeps) {
    this.controls = deps.controls;
  }

  attachControls(c: EngineControls): void {
    this.controls = c;
  }

  start(): void {
    if (this.loop !== null) throw new Error('run queue already started');
    this.loop = repeat(this.deps.clock, QUEUE_TICK_MS, () => this.pump(), this.stopController.signal);
  }

  wake(): void {
    void this.pump();
  }

  pump(): Promise<void> {
    if (this.pumping !== null) {
      this.again = true;
      return this.pumping;
    }
    this.pumping = (async () => {
      try {
        do {
          this.again = false;
          await this.pumpOnce();
        } while (this.again && !this.stopController.signal.aborted);
      } catch (err) {
        this.deps.log.error('run queue pass failed', { error: err });
      } finally {
        this.pumping = null;
      }
    })();
    return this.pumping;
  }

  running(): QueueRunning {
    return { mac: this.count('mac'), bartleby: this.count('bartleby') };
  }

  activeHandles(): string[] {
    return [...this.active.keys()];
  }

  stopTasks(handles: readonly string[], reason: 'cancelled' = 'cancelled'): void {
    for (const handle of handles) this.active.get(handle)?.controller.abort(reason);
  }

  abortAll(reason: StopReason): void {
    for (const run of this.active.values()) run.controller.abort(reason);
  }

  async idle(timeoutMs?: number): Promise<void> {
    const all = (): Promise<void> => this.waitAll();
    if (timeoutMs === undefined) {
      await all();
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
      timer.unref();
    });
    try {
      await Promise.race([all(), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async stop(): Promise<void> {
    this.stopController.abort(new Error('shutdown'));
    this.abortAll('shutdown');
    if (this.loop !== null) await this.loop;
    if (this.pumping !== null) await this.pumping;
    await this.waitAll();
  }

  private async waitAll(): Promise<void> {
    while (this.active.size > 0) await Promise.all([...this.active.values()].map((r) => r.done));
  }

  private count(host: Host): number {
    let n = 0;
    for (const run of this.active.values()) if (run.host === host) n++;
    return n;
  }

  private warnOnce(level: 'warn' | 'error', message: string): void {
    const key = `${level}:${message}`;
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.deps.log[level](message);
  }

  private mayDispatch(): boolean {
    if (this.stopController.signal.aborted) return false;
    if (this.deps.store.engine.get().control !== 'running') return false;
    return (this.controls?.usagePausedUntil() ?? null) === null;
  }

  private releaseClosed(): void {
    const { store, clock } = this.deps;
    const now = clock.now().getTime();
    for (const [handle, run] of this.active) {
      const task = store.tasks.find(handle);
      if (task?.closed_at && now - new Date(task.closed_at).getTime() >= CLOSED_RUN_GRACE_MS) {
        run.controller.abort('cancelled');
      }
    }
  }

  private isDeferred(task: TaskRecord, now: Date): boolean {
    const d = this.deferred.get(task.handle);
    if (d === undefined) return false;
    if (now.getTime() >= d.until.getTime() || task.prompt !== d.prompt) {
      this.deferred.delete(task.handle);
      return false;
    }
    return true;
  }

  private async pumpOnce(): Promise<void> {
    const { store, jobs, settings, clock, log, launchers } = this.deps;
    this.releaseClosed();
    if (!this.mayDispatch()) return;

    let macLimit: number;
    try {
      macLimit = settings.current().run_limits.mac;
    } catch (err) {
      this.warnOnce('error', `Engine settings are unavailable, so no run starts: ${String(err)}`);
      return;
    }
    const limits: Record<Host, number> = { mac: macLimit, bartleby: BARTLEBY_RUN_LIMIT };

    const now = clock.now();
    const waiting: Record<Host, TaskRecord[]> = { mac: [], bartleby: [] };
    for (const task of store.tasks.listRunnable()) {
      if (this.active.has(task.handle) || this.isDeferred(task, now)) continue;
      const route = routeTask(task);
      if (route.kind === 'engine') continue;
      if (route.kind === 'refuse') {
        this.escalate(task.handle, route.message);
        continue;
      }
      if (!jobs.runnable(task.job)) {
        const key = `queue-wait:${task.handle}`;
        if (store.handled.get(task.job, key) === undefined) {
          store.tasks.appendNote(
            task.handle,
            `Friday cannot run this task yet: the ${task.job} job has no valid job.md.`,
          );
          store.handled.mark(task.job, key);
        }
        continue;
      }
      waiting[route.host].push(task);
    }

    for (const host of HOSTS) {
      const queued = waiting[host];
      if (queued.length === 0) continue;
      const launcher = launchers[host];
      if (launcher === undefined) {
        this.warnOnce('warn', `No ${host} launcher is installed; its tasks wait as new.`);
        continue;
      }
      const reason = await launcher.ready(queued);
      if (reason !== null) {
        this.warnOnce('error', `${host} runs are not ready: ${reason}`);
        continue;
      }
      if (!this.mayDispatch()) return;
      for (const task of queued) {
        if (this.count(host) >= limits[host]) break;
        if (this.active.has(task.handle)) continue;
        const job = jobs.job(task.job);
        if (job === null) continue;
        const isRetry = store.runs.last(task.handle)?.outcome === 'interrupted';
        this.dispatch(launcher, task, job, isRetry);
      }
    }
    log.debug('run queue pass finished', { active: this.active.size });
  }

  private dispatch(
    launcher: HostLauncher,
    task: TaskRecord,
    job: NonNullable<ReturnType<JobLibrary['job']>>,
    isRetry: boolean,
  ): void {
    const controller = new AbortController();
    const entry: ActiveRun = { host: launcher.host, controller, done: Promise.resolve() };
    this.active.set(task.handle, entry);
    entry.done = this.execute(launcher, task, job, isRetry, controller.signal);
  }

  private async execute(
    launcher: HostLauncher,
    task: TaskRecord,
    job: NonNullable<ReturnType<JobLibrary['job']>>,
    isRetry: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      const report = await launcher.run({ task, job, isRetry, signal });
      if (report !== null) this.finished(task.handle, report);
    } catch (err) {
      if (signal.aborted) this.abortedBeforeStart(task, signal);
      else this.failedToStart(task, err);
    } finally {
      this.active.delete(task.handle);
      this.wake();
    }
  }

  private finished(handle: string, report: RunReport): void {
    this.failures.delete(handle);
    this.deferred.delete(handle);
    try {
      if (report.usageLimit !== null) this.controls?.noteUsageLimit(report.usageLimit);
    } catch (err) {
      this.deps.log.error('could not record the usage pause', { error: err });
    }
  }

  private abortedBeforeStart(task: TaskRecord, signal: AbortSignal): void {
    this.failures.delete(task.handle);
    this.deferred.delete(task.handle);
    if (signal.reason !== 'stop') return;
    try {
      this.escalate(task.handle, 'Stopped by Mike.');
    } catch (err) {
      this.deps.log.error('could not escalate a stopped task', { task: task.handle, error: err });
    }
  }

  private failedToStart(task: TaskRecord, err: unknown): void {
    const { log, clock } = this.deps;
    try {
      const { kind, message } = classifyStartError(err);
      if (kind === 'escalate') {
        this.escalate(task.handle, `The run could not start: ${message}`);
        return;
      }
      const count = (this.failures.get(task.handle) ?? 0) + 1;
      if (count >= START_FAILURE_LIMIT) {
        this.escalate(
          task.handle,
          `Friday could not start the run ${START_FAILURE_LIMIT} times. The last error: ${message}`,
        );
        return;
      }
      this.failures.set(task.handle, count);
      const delay = kind === 'head-moved' ? HEAD_MOVED_DELAY_MS : TRANSIENT_DELAY_MS;
      const current = this.deps.store.tasks.find(task.handle);
      this.deferred.set(task.handle, {
        until: new Date(clock.now().getTime() + delay),
        prompt: current?.prompt ?? task.prompt,
      });
      log.warn('run could not start; trying again later', { task: task.handle, kind, message });
    } catch (e) {
      log.error('could not handle a failed run start', { task: task.handle, error: e });
    }
  }

  private escalate(handle: string, note: string): void {
    this.failures.delete(handle);
    this.deferred.delete(handle);
    try {
      this.deps.store.tasks.escalate(handle, note);
    } catch (err) {
      if (err instanceof ClosedTaskError) {
        this.deps.log.info('task closed before it could be escalated', { task: handle });
        return;
      }
      throw err;
    }
  }
}
