import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { ALL_JOB_FILES, refusal, testApi, type ApiRig, type ApiRigOptions } from './support/api.js';
import { JOB_LABELS } from '../src/store/index.js';
import { BAD_CRON_MD } from './support/job-library.js';
import { REVIEWS_JOB_MD, makeCheckout } from './support/job-fixtures.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

async function withRig(fn: (rig: ApiRig) => Promise<void>, o: ApiRigOptions = {}): Promise<void> {
  const rig = await testApi(o);
  try {
    await fn(rig);
  } finally {
    await rig.close();
  }
}

const reviewsFile = (rig: ApiRig): string => path.join(rig.checkout, 'jobs', 'reviews', 'job.md');
const FULL_FIELDS = ['enabled', 'mode', 'schedule', 'timezone', 'model', 'budget_usd'];

describe('jobs.list', () => {
  it('lists the five jobs in registry order with their folders and editable fields', async () => {
    await withRig(async (rig) => {
      const { jobs } = await rig.client.call('jobs.list', {});
      assert.deepEqual(
        jobs.map((j) => j.key),
        ['reviews', 'mr-comments', 'pipelines', 'rebases', 'ad-hoc'],
      );
      const reviews = jobs[0];
      assert.equal(reviews?.name, 'Reviews');
      assert.equal(reviews?.folder, path.join(rig.checkout, 'jobs', 'reviews'));
      assert.equal(reviews?.job_file, reviewsFile(rig));
      assert.deepEqual(reviews?.editable_fields, FULL_FIELDS);
      assert.deepEqual(reviews?.settings, {
        enabled: true,
        mode: 'dry-run',
        schedule: '*/30 7-17 * * 1-5',
        timezone: 'America/Los_Angeles',
        model: 'opus',
        budget_usd: 5,
      });
      assert.equal(reviews?.problem, null);
      const adHoc = jobs[4];
      assert.equal(adHoc?.name, 'Ask Friday');
      assert.equal(adHoc?.settings?.enabled, null);
      assert.equal(adHoc?.settings?.schedule, null);
      assert.equal(adHoc?.settings?.timezone, null);
      assert.deepEqual(adHoc?.editable_fields, ['mode', 'model', 'budget_usd']);
      assert.deepEqual(adHoc?.next_runs, []);
    });
  });

  it('computes the next three runs at the job time zone from the clock', async () => {
    await withRig(async (rig) => {
      const reviews = (await rig.client.call('jobs.list', {})).jobs[0];
      assert.deepEqual(reviews?.next_runs, [
        '2026-12-14T16:30:00.000Z',
        '2026-12-14T17:00:00.000Z',
        '2026-12-14T17:30:00.000Z',
      ]);
      await rig.clock.advance(60 * 60 * 1000);
      const later = (await rig.client.call('jobs.list', {})).jobs[0];
      assert.equal(later?.next_runs[0], '2026-12-14T17:30:00.000Z');
    });
  });

  it('gives a disabled job no next runs', async () => {
    const files = {
      ...ALL_JOB_FILES,
      'jobs/reviews/job.md': REVIEWS_JOB_MD.replace('enabled: true', 'enabled: false'),
    };
    await withRig(
      async (rig) => {
        const reviews = (await rig.client.call('jobs.list', {})).jobs[0];
        assert.equal(reviews?.settings?.enabled, false);
        assert.deepEqual(reviews?.next_runs, []);
      },
      { files },
    );
  });

  it('shows null settings and every editable field for a job with no good version', async () => {
    const files = { ...ALL_JOB_FILES, 'jobs/reviews/job.md': BAD_CRON_MD };
    await withRig(
      async (rig) => {
        const reviews = (await rig.client.call('jobs.list', {})).jobs[0];
        assert.equal(reviews?.settings, null);
        assert.deepEqual(reviews?.next_runs, []);
        assert.equal(reviews?.problem?.using_last_good, false);
        assert.deepEqual(reviews?.editable_fields, FULL_FIELDS);
        assert.equal(reviews?.name, JOB_LABELS.reviews);
      },
      { files },
    );
  });

  it('keeps showing the last good settings after a bad edit', async () => {
    await withRig(async (rig) => {
      await fsp.writeFile(reviewsFile(rig), BAD_CRON_MD);
      await rig.jobs.refresh();
      const reviews = (await rig.client.call('jobs.list', {})).jobs[0];
      assert.equal(reviews?.settings?.schedule, '*/30 7-17 * * 1-5');
      assert.equal(reviews?.problem?.using_last_good, true);
      assert.ok(reviews?.problem?.message);
    });
  });
});

describe('jobs.checkField and jobs.setField', () => {
  it('returns next runs for a new schedule without touching the file', async () => {
    await withRig(async (rig) => {
      const before = fs.readFileSync(reviewsFile(rig), 'utf8');
      const r = await rig.client.call('jobs.checkField', { job: 'reviews', field: 'schedule', value: '0 9 * * 1-5' });
      assert.deepEqual(r.next_runs, [
        '2026-12-14T17:00:00.000Z',
        '2026-12-15T17:00:00.000Z',
        '2026-12-16T17:00:00.000Z',
      ]);
      assert.equal(fs.readFileSync(reviewsFile(rig), 'utf8'), before);
    });
  });

  it('changes only the model line and shows the new model at once', async () => {
    await withRig(async (rig) => {
      const before = fs.readFileSync(reviewsFile(rig), 'utf8');
      const view = await rig.client.call('jobs.setField', { job: 'reviews', field: 'model', value: 'sonnet' });
      assert.equal(view.settings?.model, 'sonnet');
      const after = fs.readFileSync(reviewsFile(rig), 'utf8');
      const a = before.split('\n');
      const b = after.split('\n');
      assert.equal(a.length, b.length);
      assert.deepEqual(
        a.flatMap((l, i) => (l === b[i] ? [] : [[l, b[i]]])),
        [['model: opus # best for review', 'model: sonnet # best for review']],
      );
      const listed = (await rig.client.call('jobs.list', {})).jobs[0];
      assert.equal(listed?.settings?.model, 'sonnet');
      assert.equal(rig.jobs.job('reviews')?.settings.model, 'sonnet');
    });
  });

  it('refuses a bad cron line with the field name and writes nothing', async () => {
    await withRig(async (rig) => {
      const before = fs.readFileSync(reviewsFile(rig), 'utf8');
      const err = await refusal(
        rig.client.call('jobs.setField', { job: 'reviews', field: 'schedule', value: '61 * * * *' }),
      );
      assert.equal(err.code, 'invalid_value');
      assert.equal(err.field, 'schedule');
      assert.equal(fs.readFileSync(reviewsFile(rig), 'utf8'), before);
      const check = await refusal(
        rig.client.call('jobs.checkField', { job: 'reviews', field: 'schedule', value: '61 * * * *' }),
      );
      assert.equal(check.code, 'invalid_value');
    });
  });

  it('refuses a schedule on the ad-hoc job as not allowed', async () => {
    await withRig(async (rig) => {
      const err = await refusal(
        rig.client.call('jobs.setField', { job: 'ad-hoc', field: 'schedule', value: '0 9 * * *' }),
      );
      assert.equal(err.code, 'not_allowed');
    });
  });

  it('refuses a model that is not an alias', async () => {
    await withRig(async (rig) => {
      const err = await refusal(rig.client.call('jobs.setField', { job: 'reviews', field: 'model', value: 'gpt-4' }));
      assert.equal(err.code, 'invalid_value');
      assert.equal(err.field, 'model');
    });
  });
});

describe('settings.get and settings.set', () => {
  it('returns the defaults with the checkout path resolved and no Bartleby limit', async () => {
    await withRig(async (rig) => {
      const s = await rig.client.call('settings.get', {});
      assert.equal(s.checkout_path, rig.checkout);
      assert.deepEqual(s.run_limits, { mac: 2 });
      assert.deepEqual(Object.keys(s.run_limits), ['mac']);
      assert.deepEqual(
        s.repos.map((r) => r.project),
        ['metarouter/ion', 'metarouter/roost', 'mike.andersen/friday-tests'],
      );
      assert.ok(!JSON.stringify(s).toLowerCase().includes('bartleby'));
    });
  });

  it('refuses a Bartleby limit because the contract has none', async () => {
    await withRig(async (rig) => {
      const err = await refusal(rig.client.call('settings.set', { field: 'run_limit_bartleby', value: 2 } as never));
      assert.equal(err.code, 'bad_request');
      assert.ok(!fs.readFileSync(rig.settingsFile, 'utf8').includes('bartleby'));
    });
  });

  it('saves the Mac limit and the queue honours it on its next pump', async () => {
    await withRig(async (rig) => {
      const s = await rig.client.call('settings.set', { field: 'run_limit_mac', value: 1 });
      assert.deepEqual(s.run_limits, { mac: 1 });
      assert.equal(rig.macLimit(), 1);
      assert.equal(
        (JSON.parse(fs.readFileSync(rig.settingsFile, 'utf8')) as { run_limits: { mac: number } }).run_limits.mac,
        1,
      );
      rig.reviews(1);
      rig.reviews(2);
      rig.queue.wake();
      for (let i = 0; i < 100 && rig.launcher.requests.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
      assert.equal(rig.launcher.requests.length, 1);
      await rig.queue.pump();
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(rig.launcher.requests.length, 1);
      assert.equal(rig.queue.running().mac, 1);
    });
  });

  it('refuses a Mac limit outside 1 to 16 before it reaches the settings file', async () => {
    await withRig(async (rig) => {
      const before = fs.readFileSync(rig.settingsFile, 'utf8');
      for (const value of [0, 17, 1.5]) {
        const err = await refusal(rig.client.call('settings.set', { field: 'run_limit_mac', value }));
        assert.equal(err.code, 'bad_request');
      }
      assert.equal(fs.readFileSync(rig.settingsFile, 'utf8'), before);
    });
  });

  it('refuses a checkout folder with no jobs folder and leaves the file alone', async () => {
    await withRig(async (rig) => {
      const before = fs.readFileSync(rig.settingsFile, 'utf8');
      const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-bare-'));
      const err = await refusal(rig.client.call('settings.set', { field: 'checkout_path', value: bare }));
      assert.equal(err.code, 'invalid_value');
      assert.equal(err.field, 'checkout_path');
      assert.equal(fs.readFileSync(rig.settingsFile, 'utf8'), before);
    });
  });

  it('switches to another checkout and shows its jobs at once', async () => {
    await withRig(async (rig) => {
      const other = await makeCheckout({
        ...ALL_JOB_FILES,
        'jobs/reviews/job.md': REVIEWS_JOB_MD.replace('name: Reviews', 'name: Other Reviews'),
      });
      const s = await rig.client.call('settings.set', { field: 'checkout_path', value: other });
      assert.equal(s.checkout_path, other);
      const reviews = (await rig.client.call('jobs.list', {})).jobs[0];
      assert.equal(reviews?.name, 'Other Reviews');
      assert.equal(reviews?.folder, path.join(other, 'jobs', 'reviews'));
    });
  });

  it('reports a broken settings file as an engine error naming where it is wrong', async () => {
    await withRig(async (rig) => {
      const good = JSON.parse(fs.readFileSync(rig.settingsFile, 'utf8')) as { run_limits: { mac: number } };
      fs.writeFileSync(rig.settingsFile, JSON.stringify({ ...good, run_limits: { mac: 0 } }));
      const pointer = await refusal(rig.client.call('settings.get', {}));
      assert.equal(pointer.code, 'engine_error');
      assert.match(pointer.message, /settings\.json is invalid at \/run_limits\/mac: /);
      fs.writeFileSync(rig.settingsFile, '{not json');
      const json = await refusal(rig.client.call('settings.get', {}));
      assert.equal(json.code, 'engine_error');
      assert.match(json.message, /settings\.json is invalid at the top level: /);
    });
  });
});
