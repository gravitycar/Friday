import fs from 'node:fs/promises';
import path from 'node:path';
import { JobLibrary } from '../../src/jobs/library.js';
import type { JobLibraryDeps } from '../../src/jobs/library.js';
import { createLogger } from '../../src/log.js';
import { DEFAULT_ENGINE_SETTINGS } from '../../src/settings/engine-settings.js';
import type { TaskRecord } from '../../src/store/types.js';
import type { Store } from '../../src/store/index.js';
import { makeCheckout, REVIEWS_JOB_MD } from './job-fixtures.js';
import { testStore } from './store.js';

export const GOOD_SCHEDULE = '*/30 7-17 * * 1-5';

export function reviewsWith(from: string, to: string): string {
  if (!REVIEWS_JOB_MD.includes(from)) throw new Error(`fixture lacks ${from}`);
  return REVIEWS_JOB_MD.replace(from, to);
}

export const BAD_CRON_MD = reviewsWith('"*/30 7-17 * * 1-5"', '"*/30 7-17 * * 1-8"');

export interface LibraryRig {
  checkout: string;
  store: Store;
  file: string;
  lines: Record<string, unknown>[];
  library: JobLibrary;
  write: (rel: string, text: string) => Promise<void>;
  remove: (rel: string) => Promise<void>;
  makeLibrary: (over?: Partial<JobLibraryDeps>) => JobLibrary;
  reopen: () => Store;
  settingsFault: { error: Error | null };
}

export async function libraryRig(
  files: Record<string, string> = { 'jobs/reviews/job.md': REVIEWS_JOB_MD },
  over: Partial<JobLibraryDeps> = {},
): Promise<LibraryRig> {
  const checkout = await makeCheckout(files);
  const t = testStore();
  const settingsFault: { error: Error | null } = { error: null };
  const lines: Record<string, unknown>[] = [];
  const log = createLogger({
    name: 'test',
    level: 'debug',
    sink: (l) => lines.push(JSON.parse(l) as Record<string, unknown>),
  });
  const makeLibrary = (o: Partial<JobLibraryDeps> = {}): JobLibrary =>
    new JobLibrary({
      store: t.store,
      log,
      now: () => new Date('2026-12-14T16:00:00.000Z'),
      settings: () =>
        settingsFault.error === null
          ? Promise.resolve({ ...DEFAULT_ENGINE_SETTINGS, checkout_path: checkout })
          : Promise.reject(settingsFault.error),
      ...over,
      ...o,
    });
  return {
    checkout,
    store: t.store,
    file: t.file,
    lines,
    library: makeLibrary(),
    makeLibrary,
    reopen: () => t.reopen(),
    settingsFault,
    write: async (rel, text) => {
      const target = path.join(checkout, rel);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, text);
    },
    remove: (rel) => fs.rm(path.join(checkout, rel), { recursive: true, force: true }),
  };
}

export function reviewsItems(rig: LibraryRig): TaskRecord[] {
  return rig.store.tasks.listNeedsMe().filter((t) => t.job === 'reviews');
}
