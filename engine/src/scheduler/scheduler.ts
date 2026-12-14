import type { JobKey } from '../api/contract.js';
import type { JobLibrary } from '../jobs/library.js';
import { JOB_KEYS, jobDefinition } from '../jobs/registry.js';
import { createSchedule } from '../jobs/schedule.js';
import type { JobSchedule } from '../jobs/schedule.js';
import { runCycle } from './cycle.js';
import type { CycleDeps } from './cycle.js';
import type { CycleReport } from './types.js';

export const TICK_MS = 5_000;
export const CATCH_UP_WINDOW_MS = 30 * 60_000;

export interface SchedulerDeps extends CycleDeps {
  jobs: JobLibrary;
  onCycle?: (report: CycleReport) => void;
}

export interface JobScheduleStatus {
  job: JobKey;
  next_due: string | null;
  running: boolean;
  last: CycleReport | null;
}

interface JobState {
  sig: string;
  schedule: JobSchedule;
  nextDue: Date | null;
}

export class Scheduler {
  private readonly states = new Map<JobKey, JobState>();
  private readonly running = new Map<JobKey, Promise<void>>();
  private readonly last = new Map<JobKey, CycleReport>();
  private readonly stopController = new AbortController();
  private loop: Promise<void> | null = null;
  private firstTick = true;

  constructor(private readonly deps: SchedulerDeps) {}

  start(): void {
    if (this.loop !== null) throw new Error('scheduler already started');
    this.firstTick = true;
    this.loop = this.run();
  }

  async stop(): Promise<void> {
    this.stopController.abort(new Error('shutdown'));
    if (this.loop !== null) await this.loop;
    await this.idle();
  }

  async idle(): Promise<void> {
    while (this.running.size > 0) await Promise.all([...this.running.values()]);
  }

  status(): JobScheduleStatus[] {
    return JOB_KEYS.filter((key) => jobDefinition(key).scheduled).map((job) => ({
      job,
      next_due: this.states.get(job)?.nextDue?.toISOString() ?? null,
      running: this.running.has(job),
      last: this.last.get(job) ?? null,
    }));
  }

  async tick(): Promise<void> {
    const { clock, settings, store, jobs, log } = this.deps;
    const now = clock.now();
    await settings.refresh();
    const control = store.engine.get().control;
    const stopSignal = this.stopController.signal;
    for (const key of JOB_KEYS) {
      if (!jobDefinition(key).scheduled) continue;
      const job = jobs.job(key);
      if (job === null || job.settings.enabled !== true) {
        this.states.delete(key);
        continue;
      }
      const { schedule: expr, timezone } = job.settings;
      if (expr === null || timezone === null) {
        throw new Error(`The ${key} job is enabled but has no schedule or timezone`);
      }
      const sig = `${expr}|${timezone}`;
      let state = this.states.get(key);
      if (state === undefined || state.sig !== sig) {
        const schedule = createSchedule(expr, timezone);
        const catchUp = this.firstTick && state === undefined;
        state = {
          sig,
          schedule,
          nextDue: schedule.nextAfter(catchUp ? new Date(now.getTime() - CATCH_UP_WINDOW_MS) : now),
        };
        this.states.set(key, state);
        if (!catchUp) continue;
      }
      if (state.nextDue === null || now < state.nextDue) continue;
      const due = state.nextDue;
      state.nextDue = state.schedule.nextAfter(now);
      if (control !== 'running') {
        log.info('cycle skipped: engine paused', { job: key, control, due: due.toISOString() });
        continue;
      }
      if (now.getTime() - due.getTime() > CATCH_UP_WINDOW_MS) {
        log.info('missed cycle skipped', { job: key, due: due.toISOString() });
        continue;
      }
      if (this.running.has(key)) {
        log.warn('previous cycle still running', { job: key, due: due.toISOString() });
        continue;
      }
      const cycle = runCycle(this.deps, job, due, stopSignal)
        .then((report) => {
          this.last.set(key, report);
          try {
            this.deps.onCycle?.(report);
          } catch (err) {
            log.error('cycle listener failed', { job: key, error: err });
          }
        })
        .catch((err: unknown) => {
          log.error('cycle crashed', { job: key, error: err });
        })
        .finally(() => {
          this.running.delete(key);
        });
      this.running.set(key, cycle);
    }
    this.firstTick = false;
  }

  private async run(): Promise<void> {
    const stopSignal = this.stopController.signal;
    while (!stopSignal.aborted) {
      try {
        await this.tick();
      } catch (err) {
        this.deps.log.error('scheduler tick failed', { error: err });
      }
      await this.deps.clock.sleep(TICK_MS, stopSignal);
    }
  }
}
