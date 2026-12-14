import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { EngineState } from '../src/api/contract.js';
import { EngineControlNotAllowedError } from '../src/queue/errors.js';
import { controlsFor, engineStateOf } from '../src/queue/controls.js';
import { queueRig, settle, START } from './support/queue-rig.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

const now = new Date(START);
const future = new Date(now.getTime() + 60_000).toISOString();
const past = new Date(now.getTime() - 60_000).toISOString();
const base = { updated_at: START };

describe('engine state and allowed controls', () => {
  const states: [string, 'running' | 'paused' | 'stopped', string | null, EngineState, string[]][] = [
    ['stopped', 'stopped', null, 'stopped', ['resume']],
    ['stopped with a usage pause', 'stopped', future, 'stopped', ['resume']],
    ['paused', 'paused', null, 'paused', ['resume', 'stop']],
    ['paused with a usage pause', 'paused', future, 'paused', ['resume', 'stop']],
    ['running with a future usage pause', 'running', future, 'paused_usage', ['pause', 'stop']],
    ['running with a past usage pause', 'running', past, 'running', ['pause', 'stop']],
    ['running with no usage pause', 'running', null, 'running', ['pause', 'stop']],
  ];
  for (const [name, control, until, state, controls] of states) {
    it(`maps ${name}`, () => {
      const derived = engineStateOf({ control, usage_paused_until: until, ...base }, now);
      assert.equal(derived.state, state);
      assert.equal(derived.usage_paused_until, state === 'paused_usage' ? until : null);
      assert.deepEqual(controlsFor(derived.state), controls);
    });
  }

  it('treats a usage pause ending exactly now as over', () => {
    const derived = engineStateOf({ control: 'running', usage_paused_until: START, ...base }, now);
    assert.equal(derived.state, 'running');
  });
});

describe('engine controls', () => {
  it('lets a running agent finish on pause and starts nothing new', async () => {
    const rig = await queueRig({ macLimit: 1 });
    const a = rig.reviews(1);
    rig.reviews(2);
    await rig.queue.pump();
    rig.store.tasks.markInProgress(a.handle);
    const view = rig.controls.pause();
    assert.equal(view.state, 'paused');
    assert.deepEqual(view.controls, ['resume', 'stop']);
    assert.equal(rig.mac.requests[0]?.signal.aborted, false);
    rig.mac.finish(a.handle, rig.mac.report('reported'));
    await settle();
    await rig.queue.pump();
    assert.equal(rig.mac.requests.length, 1);
    assert.equal(rig.store.tasks.get(a.handle).status, 'in progress');
  });

  it('ends every run on stop and escalates each task', async () => {
    const rig = await queueRig();
    const m = rig.reviews(1);
    const b = rig.adHoc(1, { run_host: 'bartleby' });
    await rig.queue.pump();
    const view = await rig.controls.stop();
    assert.equal(view.state, 'stopped');
    assert.deepEqual(view.controls, ['resume']);
    assert.deepEqual(
      [...rig.mac.requests, ...rig.bartleby.requests].map((r): unknown => r.signal.reason),
      ['stop', 'stop'],
    );
    for (const handle of [m.handle, b.handle]) {
      const task = rig.store.tasks.get(handle);
      assert.equal(task.status, 'needs feedback');
      assert.match(task.notes, /Stopped by Mike\./);
    }
    assert.equal(view.running.mac + view.running.bartleby, 0);
  });

  it('persists stop and pause across a restart and starts nothing', async () => {
    const rig = await queueRig();
    await rig.controls.stop();
    const task = rig.reviews(1);
    const afterStop = rig.build(rig.lib.reopen());
    assert.equal(afterStop.controls.view().state, 'stopped');
    await afterStop.queue.pump();
    assert.equal(rig.mac.requests.length, 0);
    afterStop.controls.resume();
    afterStop.controls.pause();
    const afterPause = rig.build(rig.lib.reopen());
    assert.equal(afterPause.controls.view().state, 'paused');
    await afterPause.queue.pump();
    assert.equal(rig.mac.requests.length, 0);
    assert.equal(rig.store.tasks.get(task.handle).status, 'new');
  });

  it('starts a waiting task on resume', async () => {
    const rig = await queueRig();
    await rig.controls.stop();
    rig.reviews(1);
    await rig.queue.pump();
    assert.equal(rig.mac.requests.length, 0);
    const view = rig.controls.resume();
    assert.equal(view.state, 'running');
    await settle();
    assert.equal(rig.mac.requests.length, 1);
  });

  it('starts a waiting task on resume from pause', async () => {
    const rig = await queueRig();
    rig.controls.pause();
    rig.reviews(1);
    await rig.queue.pump();
    assert.equal(rig.mac.requests.length, 0);
    rig.controls.resume();
    await settle();
    assert.equal(rig.mac.requests.length, 1);
  });

  it('refuses pause while stopped', async () => {
    const rig = await queueRig();
    await rig.controls.stop();
    assert.throws(() => rig.controls.pause(), EngineControlNotAllowedError);
    assert.throws(() => rig.controls.pause(), /Resume it first/);
    assert.equal(rig.controls.view().state, 'stopped');
  });

  it('accepts a repeated pause, stop and resume', async () => {
    const rig = await queueRig();
    rig.controls.pause();
    rig.controls.pause();
    rig.controls.resume();
    rig.controls.resume();
    await rig.controls.stop();
    await rig.controls.stop();
    assert.equal(rig.controls.view().state, 'stopped');
  });

  it('stops from the paused state', async () => {
    const rig = await queueRig();
    rig.controls.pause();
    assert.equal((await rig.controls.stop()).state, 'stopped');
  });

  it('reports running counts per host', async () => {
    const rig = await queueRig();
    assert.deepEqual(rig.controls.view().running, { mac: 0, bartleby: 0 });
    rig.reviews(1);
    rig.reviews(2);
    rig.adHoc(1, { run_host: 'bartleby' });
    await rig.queue.pump();
    assert.deepEqual(rig.controls.view().running, { mac: 2, bartleby: 1 });
    assert.deepEqual(rig.queue.running(), { mac: 2, bartleby: 1 });
  });
});
