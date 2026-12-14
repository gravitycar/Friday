import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { EngineClient } from '../src/api/client.js';
import { MemoryTokenStore } from '../src/credentials/tokens.js';
import { startEngine } from '../src/engine.js';
import { createLogger } from '../src/log.js';
import { apiSocketPath } from '../src/paths.js';
import { DEFAULT_ENGINE_SETTINGS } from '../src/settings/engine-settings.js';
import { FakeClock } from './support/fake-clock.js';
import { FakeGitLab, fakeClient } from './support/fake-gitlab.js';
import { makeCheckout } from './support/job-fixtures.js';
import { WEEKDAY_MD } from './support/scheduler-rig.js';
import { restoreRoot, tempRoot } from './support/temp-root.js';

afterEach(restoreRoot);

describe('a schedule changed through the API', () => {
  it('decides the next cycle with no restart and changes one line of job.md', async () => {
    const root = tempRoot();
    const md = WEEKDAY_MD.replace('"0 8 * * 1-5"', '"0 9 * * 1-5"').replace(
      "timezone: 'America/Los_Angeles'",
      'timezone: UTC',
    );
    const checkout = await makeCheckout({ 'jobs/reviews/job.md': md });
    const file = path.join(checkout, 'jobs', 'reviews', 'job.md');
    const before = fs.readFileSync(file, 'utf8');
    const clock = new FakeClock('2026-12-14T07:00:00.000Z');
    const calls: string[] = [];
    const handle = await startEngine({
      log: createLogger({ name: 'test', sink: () => undefined }),
      clock,
      tokens: new MemoryTokenStore(),
      gitlab: fakeClient(new FakeGitLab([['GET user', () => ({ id: 7, username: 'mike' })]])),
      settingsLoader: () => Promise.resolve({ ...DEFAULT_ENGINE_SETTINGS, checkout_path: checkout }),
      lockFile: path.join(root, 'engine.lock'),
      prechecks: {
        reviews: () => {
          calls.push(clock.now().toISOString());
          return Promise.resolve({ findings: [] });
        },
      },
    });
    const client = new EngineClient({ socketPath: apiSocketPath(), timeoutMs: 5_000 });
    try {
      await handle.context.scheduler.idle();
      const first = (await client.call('jobs.list', {})).jobs[0];
      assert.equal(first?.next_runs[0], '2026-12-14T09:00:00.000Z');
      const view = await client.call('jobs.setField', { job: 'reviews', field: 'schedule', value: '30 7 * * 1-5' });
      assert.equal(view.next_runs[0], '2026-12-14T07:30:00.000Z');
      const after = fs.readFileSync(file, 'utf8');
      const a = before.split('\n');
      const b = after.split('\n');
      assert.deepEqual(a.flatMap((l, i) => (l === b[i] ? [] : [l])).length, 1);
      assert.equal(calls.length, 0);
      await clock.advance(30 * 60 * 1000);
      for (let i = 0; i < 100 && calls.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
      await handle.context.scheduler.idle();
      assert.equal(calls.length, 1);
      assert.equal(calls[0], '2026-12-14T07:30:00.000Z');
    } finally {
      await client.close();
      await handle.stop('test');
    }
  });
});
