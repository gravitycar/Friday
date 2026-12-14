import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { API_VERSION } from '../src/api/contract.js';
import { ENGINE_VERSION } from '../src/version.js';
import { refusal, testApi, type ApiRig } from './support/api.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

async function withRig(fn: (rig: ApiRig) => Promise<void>): Promise<void> {
  const rig = await testApi();
  try {
    await fn(rig);
  } finally {
    await rig.close();
  }
}

describe('engine.status', () => {
  it('reports versions, the running state, its controls and the needs-me count', async () => {
    await withRig(async (rig) => {
      rig.store.tasks.escalate(rig.reviews(1).handle, 'x');
      rig.adHoc(1);
      const s = await rig.client.call('engine.status', {});
      assert.equal(s.api_version, API_VERSION);
      assert.equal(s.api_version, 1);
      assert.equal(s.engine_version, ENGINE_VERSION);
      assert.match(s.engine_version, /^\d+\.\d+\.\d+/);
      assert.equal(s.state, 'running');
      assert.deepEqual(s.controls, ['pause', 'stop']);
      assert.deepEqual(s.running, { mac: 0, bartleby: 0 });
      assert.equal(s.usage_paused_until, null);
      assert.equal(s.needs_me_count, 2);
      assert.equal(s.needs_me_count, (await rig.client.call('tasks.needsMe', {})).items.length);
    });
  });
});

describe('engine controls', () => {
  it('pauses with resume and stop offered, then resumes', async () => {
    await withRig(async (rig) => {
      const paused = await rig.client.call('engine.pause', {});
      assert.equal(paused.state, 'paused');
      assert.deepEqual(paused.controls, ['resume', 'stop']);
      const running = await rig.client.call('engine.resume', {});
      assert.equal(running.state, 'running');
      assert.deepEqual(running.controls, ['pause', 'stop']);
    });
  });

  it('stops with an active run aborted as stop and leaves only resume', async () => {
    await withRig(async (rig) => {
      const t = rig.reviews(1);
      rig.queue.wake();
      for (let i = 0; i < 200 && rig.launcher.requests.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
      assert.equal(rig.launcher.requests[0]?.task.handle, t.handle);
      assert.equal((await rig.client.call('engine.status', {})).running.mac, 1);
      const s = await rig.client.call('engine.stop', {});
      assert.equal(rig.launcher.requests[0]?.signal.aborted, true);
      assert.equal(rig.launcher.requests[0]?.signal.reason, 'stop');
      assert.equal(s.state, 'stopped');
      assert.deepEqual(s.controls, ['resume']);
      assert.equal(s.running.mac, 0);
      assert.equal(rig.store.tasks.get(t.handle).status, 'needs feedback');
    });
  });

  it('refuses a pause while stopped and resumes from stopped', async () => {
    await withRig(async (rig) => {
      await rig.client.call('engine.stop', {});
      const err = await refusal(rig.client.call('engine.pause', {}));
      assert.equal(err.code, 'not_allowed');
      assert.equal((await rig.client.call('engine.resume', {})).state, 'running');
    });
  });

  it('shows a usage pause with its end time until the reset passes', async () => {
    await withRig(async (rig) => {
      const resetsAt = new Date(rig.clock.now().getTime() + 3 * 60 * 60 * 1000);
      rig.controls.noteUsageLimit({ resetsAt, kind: 'timed', source: 'event' });
      const s = await rig.client.call('engine.status', {});
      assert.equal(s.state, 'paused_usage');
      assert.equal(s.usage_paused_until, resetsAt.toISOString());
      assert.deepEqual(s.controls, ['pause', 'stop']);
      await rig.clock.advance(4 * 60 * 60 * 1000);
      const after = await rig.client.call('engine.status', {});
      assert.equal(after.state, 'running');
      assert.equal(after.usage_paused_until, null);
    });
  });
});
