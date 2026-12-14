import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { MemoryTokenStore } from '../src/credentials/tokens.js';
import { startEngine } from '../src/engine.js';
import { createLogger } from '../src/log.js';
import { DEFAULT_ENGINE_SETTINGS } from '../src/settings/engine-settings.js';
import { FakeClock } from './support/fake-clock.js';
import { FakeGitLab, fakeClient } from './support/fake-gitlab.js';
import { makeCheckout } from './support/job-fixtures.js';
import { WEEKDAY_MD } from './support/scheduler-rig.js';
import { restoreRoot, tempRoot } from './support/temp-root.js';

afterEach(restoreRoot);

async function options(): Promise<{
  opts: Parameters<typeof startEngine>[0];
  lines: Record<string, unknown>[];
  calls: { count: number };
}> {
  const root = tempRoot();
  const checkout = await makeCheckout({ 'jobs/reviews/job.md': WEEKDAY_MD });
  const lines: Record<string, unknown>[] = [];
  const calls = { count: 0 };
  const log = createLogger({ name: 'test', sink: (l) => lines.push(JSON.parse(l) as Record<string, unknown>) });
  const fake = new FakeGitLab([['GET user', () => ({ id: 7, username: 'mike' })]]);
  return {
    lines,
    calls,
    opts: {
      log,
      clock: new FakeClock('2026-12-14T16:00:00.000Z'),
      tokens: new MemoryTokenStore(),
      gitlab: fakeClient(fake),
      settingsLoader: () => Promise.resolve({ ...DEFAULT_ENGINE_SETTINGS, checkout_path: checkout }),
      lockFile: path.join(root, 'engine.lock'),
      prechecks: {
        reviews: () => {
          calls.count++;
          return Promise.resolve({ findings: [] });
        },
      },
    },
  };
}

describe('startEngine', () => {
  it('loads jobs before the first tick, then stops cleanly and can start again', async () => {
    const { opts, calls } = await options();
    const handle = await startEngine(opts);
    assert.equal(handle.context.jobs.runnable('reviews'), true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await handle.context.scheduler.idle();
    assert.equal(calls.count, 1);
    await handle.stop('test');
    await handle.stop('again');
    const again = await startEngine({ ...(await options()).opts, lockFile: opts?.lockFile });
    await again.stop('test');
  });

  it('refuses to start while another engine holds the lock', async () => {
    const { opts } = await options();
    const handle = await startEngine(opts);
    await assert.rejects(startEngine(opts), /already running/);
    await handle.stop('test');
  });

  it('runs the first sweep at start', async () => {
    const { opts, lines } = await options();
    const handle = await startEngine(opts);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(lines.some((l) => l['msg'] === 'work folder sweep finished'));
    assert.equal(handle.context.workspaceProblem, null);
    await handle.stop('test');
  });

  it('records a workspace problem and still runs cycles when the work root is a symlink', async () => {
    const { opts, calls } = await options();
    const work = path.join(process.env['FRIDAY_ROOT'] ?? '', 'work');
    const target = path.join(path.dirname(opts?.lockFile ?? ''), 'elsewhere');
    fs.mkdirSync(target, { recursive: true });
    fs.rmSync(work, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(work), { recursive: true });
    fs.symlinkSync(target, work);
    const handle = await startEngine(opts);
    assert.ok(handle.context.workspaceProblem);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await handle.context.scheduler.idle();
    assert.equal(calls.count, 1);
    await handle.stop('test');
  });
});
