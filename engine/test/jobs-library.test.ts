import assert from 'node:assert/strict';
import fs from 'node:fs';
import { afterEach, describe, it, mock } from 'node:test';
import { EngineSettingsError } from '../src/jobs/errors.js';
import type { JobFolderScan } from '../src/jobs/job-file.js';
import { scanJobFolders } from '../src/jobs/job-file.js';
import { DEFAULT_ENGINE_SETTINGS } from '../src/settings/engine-settings.js';
import { makeCheckout } from './support/job-fixtures.js';
import { DEFAULT_POLL_MS } from '../src/jobs/library.js';
import { JOB_KEYS } from '../src/jobs/registry.js';
import { REVIEWS_JOB_MD } from './support/job-fixtures.js';
import { BAD_CRON_MD, GOOD_SCHEDULE, libraryRig, reviewsItems, reviewsWith } from './support/job-library.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(() => {
  mock.timers.reset();
  restoreRoot();
});

const SETTINGS_LOG = 'engine settings are not valid; job folders were not scanned';
const MD = 'jobs/reviews/job.md';
const NEW_SCHEDULE_MD = reviewsWith('"*/30 7-17 * * 1-5"', '"30 9 * * 1-5"');

function openedFor(lines: Record<string, unknown>[], file: string): number {
  return messages(lines, 'job file error item opened').filter((l) => String(l['task']).includes(file)).length;
}

function closedFor(lines: Record<string, unknown>[], file: string): number {
  return messages(lines, 'job file error item closed').filter((l) => String(l['task']).includes(file)).length;
}

function messages(lines: Record<string, unknown>[], msg: string): Record<string, unknown>[] {
  return lines.filter((l) => l['msg'] === msg);
}

describe('JobLibrary state machine', () => {
  it('loads a valid file at start and is runnable with no open task', async () => {
    const rig = await libraryRig();
    await rig.library.start();
    await rig.library.stop();
    assert.equal(rig.library.job('reviews')?.settings.schedule, GOOD_SCHEDULE);
    assert.equal(rig.library.runnable('reviews'), true);
    assert.equal(rig.library.status('reviews').problem, null);
    assert.deepEqual(reviewsItems(rig), []);
  });

  it('keeps the last good version through a bad edit and reports it as last good', async () => {
    const rig = await libraryRig();
    await rig.library.refresh();
    await rig.write(MD, BAD_CRON_MD);
    await rig.library.refresh();
    const status = rig.library.status('reviews');
    assert.equal(rig.library.job('reviews')?.settings.schedule, GOOD_SCHEDULE);
    assert.equal(status.problem?.using_last_good, true);
    assert.equal(status.problem?.field, 'schedule');
    assert.equal(status.problem?.file, MD);
    assert.equal(status.since, '2026-12-14T16:00:00.000Z');
    assert.equal(rig.library.runnable('reviews'), true);
  });

  it('applies a fixed edit and clears the problem', async () => {
    const rig = await libraryRig();
    await rig.library.refresh();
    await rig.write(MD, BAD_CRON_MD);
    await rig.library.refresh();
    await rig.write(MD, NEW_SCHEDULE_MD);
    await rig.library.refresh();
    assert.equal(rig.library.job('reviews')?.settings.schedule, '30 9 * * 1-5');
    assert.equal(rig.library.status('reviews').problem, null);
    assert.equal(rig.library.status('reviews').since, null);
    assert.deepEqual(rig.library.status('reviews').problems, []);
  });

  it('is not runnable when the file is bad at start', async () => {
    const rig = await libraryRig({ [MD]: BAD_CRON_MD });
    await rig.library.start();
    await rig.library.stop();
    const status = rig.library.status('reviews');
    assert.equal(rig.library.job('reviews'), null);
    assert.equal(rig.library.runnable('reviews'), false);
    assert.equal(status.problem?.using_last_good, false);
    assert.equal(status.problem?.field, 'schedule');
  });

  it('opens one error item at start for a file that is bad from the first scan, and closes it when fixed', async () => {
    const rig = await libraryRig({ [MD]: BAD_CRON_MD });
    await rig.library.start();
    await rig.library.stop();
    const items = reviewsItems(rig);
    assert.equal(items.length, 1);
    assert.match(items[0]?.description ?? '', /no good version since the engine started/);
    assert.equal(openedFor(rig.lines, 'jobs/reviews/job.md'), 1);
    await rig.write(MD, REVIEWS_JOB_MD);
    await rig.library.refresh();
    assert.equal(reviewsItems(rig).length, 0);
    assert.equal(closedFor(rig.lines, 'jobs/reviews/job.md'), 1);
    assert.equal(rig.library.runnable('reviews'), true);
  });

  it('opens one item at start for an unknown job folder and no second on later scans', async () => {
    const rig = await libraryRig({ [MD]: REVIEWS_JOB_MD, 'jobs/quick-wins/notes.md': 'x' });
    await rig.library.start();
    await rig.library.refresh();
    await rig.library.refresh();
    await rig.library.stop();
    const items = rig.store.tasks.listOpen('ad-hoc').filter((t) => t.ref === 'jobs/quick-wins');
    assert.equal(items.length, 1);
    assert.equal(messages(rig.lines, 'unknown job folder item opened').length, 1);
  });

  it('adds no second item when a restarted library sees the same bad file again', async () => {
    const rig = await libraryRig({ [MD]: BAD_CRON_MD });
    await rig.library.start();
    await rig.library.stop();
    const again = rig.makeLibrary();
    await again.start();
    await again.stop();
    assert.equal(reviewsItems(rig).length, 1);
    assert.equal(openedFor(rig.lines, 'jobs/reviews/job.md'), 1);
  });

  it('is not runnable and reports a missing file', async () => {
    const rig = await libraryRig();
    await rig.library.refresh();
    assert.equal(rig.library.runnable('pipelines'), false);
    assert.equal(rig.library.status('pipelines').problem?.message, 'job.md is missing');
    assert.equal(rig.library.status('pipelines').problem?.using_last_good, false);
  });

  it('keeps a once-good job after its file is deleted', async () => {
    const rig = await libraryRig();
    await rig.library.refresh();
    await rig.remove(MD);
    await rig.library.refresh();
    assert.equal(rig.library.runnable('reviews'), true);
    assert.equal(rig.library.status('reviews').problem?.message, 'job.md is missing');
    assert.equal(rig.library.status('reviews').problem?.using_last_good, true);
  });

  it('takes a body-only change as the new template', async () => {
    const rig = await libraryRig();
    await rig.library.refresh();
    await rig.write(MD, `${REVIEWS_JOB_MD}\nAlso check the changelog.\n`);
    await rig.library.refresh();
    assert.ok(rig.library.job('reviews')?.template.includes('Also check the changelog.'));
  });

  it('does nothing on an unchanged file: one reload line, no store writes', async () => {
    const rig = await libraryRig();
    await rig.library.refresh();
    await rig.library.refresh();
    await rig.library.refresh();
    assert.equal(messages(rig.lines, 'job reloaded').filter((l) => l['job'] === 'reviews').length, 1);
    const before = fs.readFileSync(rig.file);
    await rig.library.refresh();
    assert.deepEqual(fs.readFileSync(rig.file), before);
  });

  it('does not log or open a second item for an unchanged bad file', async () => {
    const rig = await libraryRig();
    await rig.library.refresh();
    await rig.write(MD, BAD_CRON_MD);
    await rig.library.refresh();
    await rig.library.refresh();
    assert.equal(messages(rig.lines, 'job file is not valid').filter((l) => l['job'] === 'reviews').length, 1);
    assert.equal(reviewsItems(rig).length, 1);
  });

  it('lists every problem in line order and exposes the first as the api problem', async () => {
    const rig = await libraryRig();
    await rig.library.refresh();
    await rig.write(MD, reviewsWith('model: opus', 'model: gpt').replace('"*/30 7-17 * * 1-5"', '"61 * * * *"'));
    await rig.library.refresh();
    const { problems, problem } = rig.library.status('reviews');
    assert.ok(problems.length >= 2);
    const lines = problems.map((p) => p.line ?? Infinity);
    assert.deepEqual(
      lines,
      [...lines].sort((a, b) => a - b),
    );
    assert.equal(problem?.line, problems[0]?.line);
  });

  it('statuses returns one entry per job in registry order', async () => {
    const rig = await libraryRig();
    await rig.library.refresh();
    assert.deepEqual(
      rig.library.statuses().map((s) => s.key),
      [...JOB_KEYS],
    );
  });

  it('turns an unreadable folder into a problem on every job and keeps last good', async () => {
    let fail = false;
    const rig = await libraryRig(undefined, {
      scan: (checkout): Promise<JobFolderScan> => {
        if (fail) return Promise.reject(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }));
        return scanJobFolders(checkout);
      },
    });
    await rig.library.refresh();
    fail = true;
    await rig.library.refresh();
    for (const key of JOB_KEYS) {
      assert.match(rig.library.status(key).problem?.message ?? '', /Friday could not read the job folder: EACCES/);
    }
    assert.equal(rig.library.job('reviews')?.settings.schedule, GOOD_SCHEDULE);
    assert.equal(rig.library.status('reviews').problem?.using_last_good, true);
    assert.equal(rig.library.status('pipelines').problem?.using_last_good, false);
  });

  it('turns an unreadable single job into a problem on reload', async () => {
    const rig = await libraryRig(undefined, {
      load: () => Promise.reject(new Error('disk gone')),
    });
    await rig.library.refresh();
    const status = await rig.library.reload('reviews');
    assert.match(status.problem?.message ?? '', /Friday could not read the job folder: disk gone/);
    assert.equal(status.problem?.using_last_good, true);
  });

  it('skips the scan on broken settings, keeps state and logs once per message', async () => {
    const rig = await libraryRig();
    await rig.library.refresh();
    const before = rig.library.statuses();
    const openBefore = rig.store.tasks.listOpen().length;
    rig.settingsFault.error = new EngineSettingsError('checkout_path', 'checkout_path is not a folder');
    await rig.write(MD, BAD_CRON_MD);
    await rig.library.refresh();
    await rig.library.refresh();
    assert.deepEqual(rig.library.statuses(), before);
    const errors = messages(rig.lines, SETTINGS_LOG);
    assert.equal(errors.length, 1);
    assert.equal(errors[0]?.['field'], 'checkout_path');
    assert.equal(rig.store.tasks.listOpen().length, openBefore);
    assert.deepEqual(reviewsItems(rig), []);
  });

  it('logs again when the settings message changes and after settings recover', async () => {
    const rig = await libraryRig();
    rig.settingsFault.error = new EngineSettingsError('checkout_path', 'first');
    await rig.library.refresh();
    rig.settingsFault.error = new EngineSettingsError('checkout_path', 'second');
    await rig.library.refresh();
    assert.equal(messages(rig.lines, SETTINGS_LOG).length, 2);
    rig.settingsFault.error = null;
    await rig.library.refresh();
    rig.settingsFault.error = new EngineSettingsError('checkout_path', 'second');
    await rig.library.refresh();
    assert.equal(messages(rig.lines, SETTINGS_LOG).length, 3);
  });

  it('rethrows a settings failure that is not an EngineSettingsError', async () => {
    const rig = await libraryRig(undefined, { settings: () => Promise.reject(new Error('boom')) });
    await assert.rejects(() => rig.library.refresh(), /boom/);
  });

  it('reloads one job without a full scan', async () => {
    let scans = 0;
    const rig = await libraryRig(undefined, {
      scan: (c) => {
        scans++;
        return scanJobFolders(c);
      },
    });
    await rig.library.refresh();
    assert.equal(scans, 1);
    await rig.write(MD, reviewsWith('mode: dry-run', 'mode: live'));
    const status = await rig.library.reload('reviews');
    assert.equal(scans, 1);
    assert.equal(status.job?.settings.mode, 'live');
    assert.equal(rig.library.job('reviews')?.settings.mode, 'live');
  });

  it('follows a checkout switch to a clone holding the same job file', async () => {
    const other = await makeCheckout({ [MD]: REVIEWS_JOB_MD });
    let checkout = '';
    const rig = await libraryRig(undefined, {
      settings: () => Promise.resolve({ ...DEFAULT_ENGINE_SETTINGS, checkout_path: checkout }),
    });
    checkout = rig.checkout;
    await rig.library.refresh();
    assert.ok(rig.library.job('reviews')?.folder.startsWith(rig.checkout));
    checkout = other;
    await rig.library.refresh();
    assert.ok(rig.library.job('reviews')?.folder.startsWith(other));
  });

  it('does not touch unknown folders on a single-job reload', async () => {
    const rig = await libraryRig({ [MD]: REVIEWS_JOB_MD, 'jobs/quick-wins/notes.md': 'x' });
    await rig.library.reload('reviews');
    assert.deepEqual(rig.store.tasks.listOpen(), []);
  });

  it('throws when started twice', async () => {
    const rig = await libraryRig();
    await rig.library.start();
    await assert.rejects(() => rig.library.start(), /job library already started/);
    await rig.library.stop();
  });

  it('retries the item on the next scan when the store write failed', async () => {
    const rig = await libraryRig();
    await rig.library.refresh();
    await rig.write(MD, BAD_CRON_MD);
    const real = rig.store.tasks.create.bind(rig.store.tasks);
    let fails = 1;
    rig.store.tasks.create = (input) => {
      if (input.job === 'reviews' && fails-- > 0) throw new Error('disk full');
      return real(input);
    };
    await assert.rejects(() => rig.library.refresh(), /disk full/);
    assert.equal(reviewsItems(rig).length, 0);
    await rig.library.refresh();
    assert.equal(reviewsItems(rig).length, 1);
  });

  it('holds no job setting in the store after reloads', async () => {
    const rig = await libraryRig();
    await rig.library.refresh();
    await rig.write(MD, NEW_SCHEDULE_MD);
    await rig.library.refresh();
    await rig.write(MD, BAD_CRON_MD);
    await rig.library.refresh();
    await rig.write(MD, REVIEWS_JOB_MD);
    await rig.library.refresh();
    rig.store.close();
    const text = [rig.file, `${rig.file}-wal`]
      .filter((f) => fs.existsSync(f))
      .map((f) => fs.readFileSync(f).toString('latin1'))
      .join('');
    for (const needle of [GOOD_SCHEDULE, '30 9 * * 1-5', 'America/Los_Angeles', 'budget_usd', 'review_effort']) {
      assert.ok(!text.includes(needle), needle);
    }
  });
});

describe('JobLibrary polling', () => {
  it('defaults to a three second poll', () => {
    assert.equal(DEFAULT_POLL_MS, 3000);
  });

  it('does not apply an edit before the poll interval has passed', async () => {
    const rig = await libraryRig();
    mock.timers.enable({ apis: ['setInterval'] });
    await rig.library.start();
    await rig.write(MD, NEW_SCHEDULE_MD);
    mock.timers.tick(DEFAULT_POLL_MS - 1);
    await rig.library.stop();
    assert.equal(rig.library.job('reviews')?.settings.schedule, GOOD_SCHEDULE);
  });

  it('picks up an edit on the poll tick and stops polling after stop', async () => {
    const rig = await libraryRig();
    mock.timers.enable({ apis: ['setInterval'] });
    await rig.library.start();
    await rig.write(MD, NEW_SCHEDULE_MD);
    mock.timers.tick(DEFAULT_POLL_MS);
    await rig.library.stop();
    assert.equal(rig.library.job('reviews')?.settings.schedule, '30 9 * * 1-5');
    await rig.write(MD, REVIEWS_JOB_MD);
    mock.timers.tick(DEFAULT_POLL_MS * 3);
    await rig.library.stop();
    assert.equal(rig.library.job('reviews')?.settings.schedule, '30 9 * * 1-5');
  });

  it('honours a custom poll interval', async () => {
    const rig = await libraryRig(undefined, { pollMs: 50 });
    mock.timers.enable({ apis: ['setInterval'] });
    await rig.library.start();
    await rig.write(MD, NEW_SCHEDULE_MD);
    mock.timers.tick(50);
    await rig.library.stop();
    assert.equal(rig.library.job('reviews')?.settings.schedule, '30 9 * * 1-5');
  });

  it('skips a tick that fires while a scan is still running', async () => {
    let scans = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const rig = await libraryRig(undefined, {
      scan: async (c) => {
        scans++;
        if (scans === 2) await gate;
        return scanJobFolders(c);
      },
    });
    mock.timers.enable({ apis: ['setInterval'] });
    await rig.library.start();
    assert.equal(scans, 1);
    mock.timers.tick(DEFAULT_POLL_MS);
    await new Promise((r) => setImmediate(r));
    mock.timers.tick(DEFAULT_POLL_MS);
    mock.timers.tick(DEFAULT_POLL_MS);
    release();
    await rig.library.stop();
    assert.equal(scans, 2);
  });

  it('logs a failed poll and tries again on the next tick', async () => {
    const rig = await libraryRig();
    mock.timers.enable({ apis: ['setInterval'] });
    await rig.library.start();
    await rig.write(MD, BAD_CRON_MD);
    const real = rig.store.tasks.create.bind(rig.store.tasks);
    let fails = 1;
    rig.store.tasks.create = (input) => {
      if (input.job === 'reviews' && fails-- > 0) throw new Error('disk full');
      return real(input);
    };
    mock.timers.tick(DEFAULT_POLL_MS);
    for (let i = 0; i < 200 && messages(rig.lines, 'job folder scan failed').length === 0; i++) {
      await new Promise((r) => setImmediate(r));
    }
    assert.equal(messages(rig.lines, 'job folder scan failed').length, 1);
    assert.equal(reviewsItems(rig).length, 0);
    mock.timers.tick(DEFAULT_POLL_MS);
    await rig.library.stop();
    assert.equal(reviewsItems(rig).length, 1);
  });
});
