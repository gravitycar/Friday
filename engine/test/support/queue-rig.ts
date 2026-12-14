import type { Host } from '../../src/api/contract.js';
import { createLogger } from '../../src/log.js';
import { EngineControls } from '../../src/queue/controls.js';
import { RunQueue } from '../../src/queue/queue.js';
import type { HostLauncher } from '../../src/queue/types.js';
import { EngineSettingsCache } from '../../src/settings-cache.js';
import { DEFAULT_ENGINE_SETTINGS } from '../../src/settings/engine-settings.js';
import type { Store, TaskRecord } from '../../src/store/index.js';
import { FakeClock } from './fake-clock.js';
import { FakeLauncher } from './fake-launcher.js';
import { libraryRig, type LibraryRig } from './job-library.js';
import { REVIEWS_JOB_MD } from './job-fixtures.js';
import { AD_HOC_MD } from './run-rig.js';

export const START = '2026-12-14T16:00:00.000Z';

export const settle = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
};

export interface QueueRig {
  lib: LibraryRig;
  store: Store;
  clock: FakeClock;
  lines: Record<string, unknown>[];
  limit: { mac: number };
  settings: EngineSettingsCache;
  mac: FakeLauncher;
  bartleby: FakeLauncher;
  queue: RunQueue;
  controls: EngineControls;
  build: (
    store: Store,
    launchers?: Partial<Record<Host, HostLauncher>>,
  ) => { queue: RunQueue; controls: EngineControls };
  reviews: (n: number, over?: Partial<Parameters<Store['tasks']['create']>[0]>) => TaskRecord;
  adHoc: (n: number, over?: Partial<Parameters<Store['tasks']['create']>[0]>) => TaskRecord;
  logged: (level: string, match: RegExp) => number;
}

export async function queueRig(
  o: { macLimit?: number; files?: Record<string, string>; start?: string } = {},
): Promise<QueueRig> {
  const lib = await libraryRig(o.files ?? { 'jobs/reviews/job.md': REVIEWS_JOB_MD, 'jobs/ad-hoc/job.md': AD_HOC_MD });
  await lib.library.refresh();
  const clock = new FakeClock(o.start ?? START);
  const lines: Record<string, unknown>[] = [];
  const log = createLogger({
    name: 'test',
    level: 'debug',
    sink: (l) => lines.push(JSON.parse(l) as Record<string, unknown>),
  });
  const limit = { mac: o.macLimit ?? 2 };
  const settings = new EngineSettingsCache({
    load: () =>
      Promise.resolve({ ...DEFAULT_ENGINE_SETTINGS, checkout_path: lib.checkout, run_limits: { mac: limit.mac } }),
    log,
  });
  await settings.refresh();
  const mac = new FakeLauncher('mac', lib.store);
  const bartleby = new FakeLauncher('bartleby', lib.store);
  const build: QueueRig['build'] = (store, launchers = { mac, bartleby }) => {
    const queue = new RunQueue({ store, jobs: lib.library, settings, clock, log, launchers });
    const controls = new EngineControls({ store, queue, clock, log });
    queue.attachControls(controls);
    return { queue, controls };
  };
  const { queue, controls } = build(lib.store);
  return {
    lib,
    store: lib.store,
    clock,
    lines,
    limit,
    settings,
    mac,
    bartleby,
    queue,
    controls,
    build,
    reviews: (n, over = {}) =>
      lib.store.tasks.create({ job: 'reviews', ref: `g/p!${n}`, subject: `r${n}`, created_by: 'job', ...over }),
    adHoc: (n, over = {}) =>
      lib.store.tasks.create({ job: 'ad-hoc', ref: `adhoc-${n}`, subject: `a${n}`, created_by: 'mike', ...over }),
    logged: (level, match) => lines.filter((l) => l['level'] === level && match.test(String(l['msg']))).length,
  };
}
