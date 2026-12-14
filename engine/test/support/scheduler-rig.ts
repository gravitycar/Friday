import { createActionGate } from '../../src/actions/gate.js';
import { LiveJobModeSource } from '../../src/jobs/live-mode-source.js';
import { CycleFailureItems } from '../../src/scheduler/failure-items.js';
import { MikeIdentity } from '../../src/scheduler/identity.js';
import { Scheduler } from '../../src/scheduler/scheduler.js';
import type { SchedulerDeps } from '../../src/scheduler/scheduler.js';
import type { CycleReport, Precheck, PrecheckTable } from '../../src/scheduler/types.js';
import { EngineSettingsCache } from '../../src/settings-cache.js';
import { DEFAULT_ENGINE_SETTINGS } from '../../src/settings/engine-settings.js';
import { createLogger } from '../../src/log.js';
import { FakeClock } from './fake-clock.js';
import { FakeGitLab, fakeClient } from './fake-gitlab.js';
import { libraryRig } from './job-library.js';
import type { LibraryRig } from './job-library.js';
import { REVIEWS_JOB_MD } from './job-fixtures.js';

export const WEEKDAY_MD = REVIEWS_JOB_MD.replace('"*/30 7-17 * * 1-5"', '"0 8 * * 1-5"');

export interface SchedulerRig {
  lib: LibraryRig;
  clock: FakeClock;
  fake: FakeGitLab;
  scheduler: Scheduler;
  failures: CycleFailureItems;
  reports: CycleReport[];
  lines: Record<string, unknown>[];
  calls: { count: number };
  deps: SchedulerDeps;
}

export async function schedulerRig(
  opts: {
    start?: string;
    md?: string;
    precheck?: Precheck;
    onCycle?: (r: CycleReport) => void;
    prechecks?: PrecheckTable;
  } = {},
): Promise<SchedulerRig> {
  const lib = await libraryRig({ 'jobs/reviews/job.md': opts.md ?? WEEKDAY_MD });
  await lib.library.refresh();
  const clock = new FakeClock(opts.start ?? '2026-12-14T15:00:00.000Z');
  const fake = new FakeGitLab([['GET user', () => ({ id: 7, username: 'mike' })]]);
  const client = fakeClient(fake);
  const lines: Record<string, unknown>[] = [];
  const log = createLogger({
    name: 'test',
    level: 'debug',
    sink: (l) => lines.push(JSON.parse(l) as Record<string, unknown>),
  });
  const settings = new EngineSettingsCache({
    load: () => Promise.resolve({ ...DEFAULT_ENGINE_SETTINGS, checkout_path: lib.checkout }),
    log,
  });
  await settings.refresh();
  const calls = { count: 0 };
  const stub: Precheck = opts.precheck ?? (() => Promise.resolve({ findings: [] }));
  const reports: CycleReport[] = [];
  const deps: SchedulerDeps = {
    store: lib.store,
    gitlab: client.reader(),
    gate: createActionGate({ store: lib.store, gitlab: client, modes: new LiveJobModeSource(lib.library) }),
    identity: new MikeIdentity(client.reader(), log),
    settings,
    prechecks:
      opts.prechecks ??
      ({
        reviews: (ctx) => {
          calls.count++;
          return stub(ctx);
        },
      } satisfies PrecheckTable),
    failures: new CycleFailureItems(lib.store, log),
    clock,
    log,
    jobs: lib.library,
    onCycle: (r) => {
      reports.push(r);
      opts.onCycle?.(r);
    },
  };
  return { lib, clock, fake, scheduler: new Scheduler(deps), failures: deps.failures, reports, lines, calls, deps };
}
