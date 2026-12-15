import type { Logger } from '../log.js';
import type { HostLauncher, HostRunRequest } from '../queue/types.js';
import type { RunReport } from '../runs/launcher.js';
import type { Clock } from '../scheduler/types.js';
import type { Store, TaskRecord } from '../store/index.js';
import { BartlebyUnreachableError } from './errors.js';
import type { BartlebyRunLauncher } from './launcher.js';
import type { BartlebyRemoteApi } from './remote.js';

export const READY_TTL_MS = 60_000;
export const WAIT_LIMIT_MS = 24 * 60 * 60_000;
export const WAITING_NOTE = 'Waiting for Bartleby';
export const WAIT_EXPIRED_NOTE = 'Bartleby has not answered for 24 hours, so Friday stopped waiting.';
export const RESUME_WAIT_EXPIRED_NOTE =
  'Your Bartleby Resume session has been open for 24 hours, so Friday stopped waiting. Close it to let Bartleby runs start.';
export const UNREACHABLE_REASON = 'Bartleby did not answer over SSH.';
export const RESUME_REASON = 'Mike has a Bartleby Resume session open.';

interface Probe {
  at: number;
  reason: string | null;
  resume: boolean;
  reachable: boolean;
}

export interface BartlebyHostDeps {
  launcher: BartlebyRunLauncher;
  remote: BartlebyRemoteApi;
  store: Store;
  clock: Clock;
  log: Logger;
}

function waitKey(handle: string): string {
  return `bartleby-wait:${handle}`;
}

export class BartlebyHost implements HostLauncher {
  readonly host = 'bartleby' as const;
  private probeCache: Probe | null = null;
  private swept = false;
  private holder: Promise<void> | null = null;
  private readonly active = new Set<string>();

  constructor(private readonly d: BartlebyHostDeps) {}

  private async probe(): Promise<Probe> {
    const nowMs = this.d.clock.now().getTime();
    if (this.probeCache !== null && nowMs - this.probeCache.at < READY_TTL_MS) return this.probeCache;
    const result = await this.measure(nowMs);
    this.probeCache = result;
    return result;
  }

  private async measure(at: number): Promise<Probe> {
    const { remote, log } = this.d;
    try {
      await remote.ping();
    } catch (e) {
      const unreachable = e instanceof BartlebyUnreachableError;
      if (!unreachable) log.warn('Bartleby ping failed', { error: String(e) });
      return {
        at,
        reason: unreachable ? UNREACHABLE_REASON : e instanceof Error ? e.message : String(e),
        resume: false,
        reachable: false,
      };
    }
    if (!this.swept && this.holder === null) {
      const release = await this.acquire(new AbortController().signal);
      try {
        await remote.sweepRunFiles();
        this.swept = true;
      } catch (e) {
        log.warn('could not sweep leftover run files on Bartleby', { error: String(e) });
      } finally {
        release();
      }
    }
    try {
      const sessions = await remote.resumeSessions();
      if (sessions.length > 0) return { at, reason: RESUME_REASON, resume: true, reachable: true };
    } catch (e) {
      if (e instanceof BartlebyUnreachableError)
        return { at, reason: UNREACHABLE_REASON, resume: false, reachable: false };
      const message = e instanceof Error ? e.message : String(e);
      log.warn('could not check Bartleby for an open Resume session', { error: message });
      return {
        at,
        reason: `Friday could not check Bartleby for an open Resume session: ${message}`,
        resume: false,
        reachable: true,
      };
    }
    return { at, reason: null, resume: false, reachable: true };
  }

  busy(): boolean {
    return this.holder !== null;
  }

  async reachable(): Promise<boolean> {
    return (await this.probe()).reachable;
  }

  async ready(waiting: readonly TaskRecord[]): Promise<string | null> {
    const { store, clock, log } = this.d;
    if (this.holder !== null) return null;
    const probe = await this.probe();
    const now = clock.now();
    if (probe.reason === null) {
      for (const task of waiting) {
        const marker = store.handled.get(task.job, waitKey(task.handle));
        if (marker !== undefined && marker.value !== null) store.handled.mark(task.job, waitKey(task.handle), null);
      }
      return null;
    }
    for (const task of waiting) {
      const key = waitKey(task.handle);
      const marker = store.handled.get(task.job, key);
      try {
        if (marker === undefined || marker.value === null) {
          store.tasks.appendNote(task.handle, WAITING_NOTE);
          store.handled.mark(task.job, key, now.toISOString());
        } else if (now.getTime() - new Date(marker.value).getTime() > WAIT_LIMIT_MS) {
          store.tasks.escalate(task.handle, probe.resume ? RESUME_WAIT_EXPIRED_NOTE : WAIT_EXPIRED_NOTE);
          store.handled.mark(task.job, key, null);
        }
      } catch (e) {
        log.warn('could not record that a task is waiting for Bartleby', { task: task.handle, error: String(e) });
      }
    }
    return probe.reason;
  }

  activeHandles(): string[] {
    return [...this.active];
  }

  private async acquire(signal: AbortSignal): Promise<() => void> {
    while (this.holder !== null) {
      if (signal.aborted) throw new Error('The run was stopped while it waited for Bartleby.');
      const held = this.holder;
      await Promise.race([
        held,
        new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true });
        }),
      ]);
    }
    if (signal.aborted) throw new Error('The run was stopped while it waited for Bartleby.');
    let release: () => void = () => undefined;
    this.holder = new Promise<void>((resolve) => {
      release = () => {
        this.holder = null;
        resolve();
      };
    });
    return release;
  }

  async run(req: HostRunRequest): Promise<RunReport | null> {
    const release = await this.acquire(req.signal);
    this.active.add(req.task.handle);
    try {
      return await this.d.launcher.run(req);
    } finally {
      this.active.delete(req.task.handle);
      release();
    }
  }
}
