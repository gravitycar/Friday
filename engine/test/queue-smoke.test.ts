import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { createLogger } from '../src/log.js';
import { EngineControls } from '../src/queue/controls.js';
import { RunQueue } from '../src/queue/queue.js';
import { EngineSettingsCache } from '../src/settings-cache.js';
import { DEFAULT_ENGINE_SETTINGS } from '../src/settings/engine-settings.js';
import { FakeClock } from './support/fake-clock.js';
import { FakeLauncher } from './support/fake-launcher.js';
import { libraryRig } from './support/job-library.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

describe('run queue smoke', () => {
  it('limits Mac runs, honours Stop, and pauses for a usage limit', async () => {
    const lib = await libraryRig();
    await lib.library.refresh();
    const clock = new FakeClock('2026-12-14T16:00:00.000Z');
    const log = createLogger({ name: 'test', sink: () => undefined });
    const settings = new EngineSettingsCache({
      load: () => Promise.resolve({ ...DEFAULT_ENGINE_SETTINGS, checkout_path: lib.checkout }),
      log,
    });
    await settings.refresh();
    const mac = new FakeLauncher('mac', lib.store);
    const queue = new RunQueue({ store: lib.store, jobs: lib.library, settings, clock, log, launchers: { mac } });
    const controls = new EngineControls({ store: lib.store, queue, clock, log });
    queue.attachControls(controls);
    const make = (n: number): string =>
      lib.store.tasks.create({ job: 'reviews', ref: `g/p!${n}`, subject: `t${n}`, created_by: 'job' }).handle;
    const [a, b, c] = [make(1), make(2), make(3)] as [string, string, string];
    await queue.pump();
    assert.equal(mac.requests.length, 2);
    lib.store.tasks.close(a, 'done-auto');
    mac.finish(
      a,
      mac.report('reported', {
        usageLimit: { kind: 'timed', resetsAt: new Date('2026-12-14T19:00:00Z'), source: 'event' },
      }),
    );
    await new Promise((r) => setImmediate(r));
    assert.equal(controls.view().state, 'paused_usage');
    assert.equal(mac.requests.length, 2);
    await clock.advance(3 * 60 * 60_000);
    await queue.pump();
    assert.equal(mac.requests.length, 3);
    assert.equal(controls.view().state, 'running');
    const view = await controls.stop();
    assert.equal(view.state, 'stopped');
    assert.equal(lib.store.tasks.get(b).status, 'needs feedback');
    assert.equal(lib.store.tasks.get(c).status, 'needs feedback');
    assert.throws(() => controls.pause(), /stopped/);
    await queue.stop();
  });
});
