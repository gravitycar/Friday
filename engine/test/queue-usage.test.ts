import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { USAGE_DEFAULT_PAUSE_MS, usagePauseUntil } from '../src/queue/usage.js';
import type { UsageLimitSignal } from '../src/runs/stream.js';
import { queueRig, settle, START } from './support/queue-rig.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

const HOUR = 60 * 60_000;
const at = (ms: number): Date => new Date(new Date(START).getTime() + ms);
const signal = (resetsAt: Date | null, kind: UsageLimitSignal['kind'] = 'timed'): UsageLimitSignal => ({
  kind,
  resetsAt,
  source: 'event',
});

describe('usagePauseUntil', () => {
  it('uses a reset in the future', () => {
    assert.equal(usagePauseUntil(signal(at(3 * HOUR)), at(0)).getTime(), at(3 * HOUR).getTime());
  });

  it('pauses for one hour when there is no reset', () => {
    assert.equal(usagePauseUntil(signal(null), at(0)).getTime(), at(0).getTime() + USAGE_DEFAULT_PAUSE_MS);
    assert.equal(USAGE_DEFAULT_PAUSE_MS, HOUR);
  });

  it('pauses for one hour when the reset is already past or now', () => {
    assert.equal(usagePauseUntil(signal(at(-HOUR)), at(0)).getTime(), at(HOUR).getTime());
    assert.equal(usagePauseUntil(signal(at(0)), at(0)).getTime(), at(HOUR).getTime());
  });

  it('pauses for one hour for a credits signal without a reset', () => {
    assert.equal(usagePauseUntil(signal(null, 'credits'), at(0)).getTime(), at(HOUR).getTime());
  });
});

describe('usage pause in the queue', () => {
  async function limited(
    reset: Date | null,
    kind: UsageLimitSignal['kind'] = 'timed',
    macLimit = 1,
  ): ReturnType<typeof queueRig> {
    const rig = await queueRig({ macLimit });
    const a = rig.reviews(1);
    rig.reviews(2);
    await rig.queue.pump();
    rig.store.tasks.close(a.handle, 'done-auto');
    rig.mac.finish(a.handle, rig.mac.report('usage_limit', { usageLimit: signal(reset, kind) }));
    await settle();
    return rig;
  }

  it('pauses until the reported reset and then runs the waiting task', async () => {
    const rig = await limited(at(3 * HOUR));
    assert.equal(rig.controls.view().state, 'paused_usage');
    assert.equal(rig.controls.view().usage_paused_until, at(3 * HOUR).toISOString());
    assert.equal(rig.mac.requests.length, 1);
    await rig.clock.advance(2 * HOUR + 59 * 60_000);
    await rig.queue.pump();
    assert.equal(rig.mac.requests.length, 1);
    await rig.clock.advance(60_000);
    await rig.queue.pump();
    assert.equal(rig.mac.requests.length, 2);
    assert.equal(rig.store.engine.get().usage_paused_until, null);
    assert.equal(rig.controls.view().state, 'running');
    assert.equal(rig.logged('info', /usage pause ended/), 1);
  });

  it('pauses for one hour when the signal has no reset', async () => {
    const rig = await limited(null);
    assert.equal(rig.controls.view().usage_paused_until, at(HOUR).toISOString());
    await rig.clock.advance(HOUR - 1000);
    await rig.queue.pump();
    assert.equal(rig.mac.requests.length, 1);
    await rig.clock.advance(1000);
    await rig.queue.pump();
    assert.equal(rig.mac.requests.length, 2);
  });

  it('pauses for one hour when the reset is already past', async () => {
    const rig = await limited(at(-HOUR));
    assert.equal(rig.controls.view().usage_paused_until, at(HOUR).toISOString());
  });

  it('pauses for one hour for a credits signal', async () => {
    const rig = await limited(null, 'credits');
    assert.equal(rig.controls.view().state, 'paused_usage');
    assert.equal(rig.controls.view().usage_paused_until, at(HOUR).toISOString());
  });

  it('keeps the later reset when a second signal has an earlier one', async () => {
    const rig = await limited(at(3 * HOUR));
    rig.controls.noteUsageLimit(signal(at(HOUR)));
    assert.equal(rig.store.engine.get().usage_paused_until, at(3 * HOUR).toISOString());
    rig.controls.noteUsageLimit(signal(at(5 * HOUR)));
    assert.equal(rig.store.engine.get().usage_paused_until, at(5 * HOUR).toISOString());
  });

  it('is not cleared by resume', async () => {
    const rig = await limited(at(3 * HOUR));
    rig.controls.pause();
    assert.equal(rig.controls.view().state, 'paused');
    const view = rig.controls.resume();
    assert.equal(view.state, 'paused_usage');
    await settle();
    assert.equal(rig.mac.requests.length, 1);
  });

  it('survives a restart', async () => {
    const rig = await limited(at(3 * HOUR));
    const reopened = rig.build(rig.lib.reopen());
    assert.equal(reopened.controls.view().state, 'paused_usage');
    await reopened.queue.pump();
    assert.equal(rig.mac.requests.length, 1);
  });
});
