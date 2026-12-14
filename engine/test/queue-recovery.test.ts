import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { createLogger } from '../src/log.js';
import { recoverInterruptedRuns, RETRY_FAILED_NOTE, RETRY_NOTE } from '../src/queue/recovery.js';
import type { Store, TaskRecord } from '../src/store/index.js';
import { queueRig } from './support/queue-rig.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

const log = createLogger({ name: 'test', sink: () => undefined });

function openRun(store: Store, task: TaskRecord, isRetry: boolean): void {
  store.runs.start({
    task: task.handle,
    host: 'mac',
    folder: '/x',
    job_commit: 'abcdef0123',
    job_folder_dirty: false,
    is_retry: isRetry,
  });
}

describe('recoverInterruptedRuns', () => {
  it('requeues an interrupted first run and the next dispatch is a retry', async () => {
    const rig = await queueRig();
    const task = rig.reviews(1);
    openRun(rig.store, task, false);
    const result = recoverInterruptedRuns(rig.store, log);
    assert.deepEqual(result, { requeued: [task.handle], escalated: [] });
    assert.equal(rig.store.runs.last(task.handle)?.outcome, 'interrupted');
    const after = rig.store.tasks.get(task.handle);
    assert.equal(after.status, 'new');
    assert.ok(after.notes.includes(RETRY_NOTE));
    await rig.queue.pump();
    assert.equal(rig.mac.requests[0]?.isRetry, true);
  });

  it('escalates when the retry itself was interrupted', async () => {
    const rig = await queueRig();
    const task = rig.reviews(1);
    openRun(rig.store, task, true);
    const result = recoverInterruptedRuns(rig.store, log);
    assert.deepEqual(result, { requeued: [], escalated: [task.handle] });
    const after = rig.store.tasks.get(task.handle);
    assert.equal(after.status, 'needs feedback');
    assert.ok(after.notes.includes(RETRY_FAILED_NOTE));
    await rig.queue.pump();
    assert.equal(rig.mac.requests.length, 0);
  });

  it('dispatches the retry with the retry flag and does not run a third time when it fails', async () => {
    const rig = await queueRig();
    const task = rig.reviews(1);
    openRun(rig.store, task, false);
    recoverInterruptedRuns(rig.store, log);
    await rig.queue.pump();
    assert.equal(rig.mac.requests.length, 1);
    rig.store.tasks.escalate(task.handle, 'failed again');
    rig.mac.finish(task.handle, rig.mac.report('failed'));
    await new Promise((r) => setImmediate(r));
    await rig.queue.pump();
    assert.equal(rig.mac.requests.length, 1);
    assert.equal(rig.store.tasks.get(task.handle).status, 'needs feedback');
  });

  it('keeps a second recovery with no run started from granting another retry or escalating', async () => {
    const rig = await queueRig();
    const task = rig.reviews(1);
    openRun(rig.store, task, false);
    recoverInterruptedRuns(rig.store, log);
    const second = recoverInterruptedRuns(rig.store, log);
    assert.deepEqual(second, { requeued: [], escalated: [] });
    assert.equal(rig.store.tasks.get(task.handle).status, 'new');
    await rig.queue.pump();
    assert.equal(rig.mac.requests[0]?.isRetry, true);
  });

  it('leaves a cancelled task untouched', async () => {
    const rig = await queueRig();
    const task = rig.reviews(1);
    openRun(rig.store, task, false);
    rig.store.tasks.cancel(task.handle);
    const before = rig.store.tasks.get(task.handle);
    const result = recoverInterruptedRuns(rig.store, log);
    assert.deepEqual(result, { requeued: [], escalated: [] });
    assert.deepEqual(rig.store.tasks.get(task.handle), before);
    assert.equal(rig.store.runs.last(task.handle)?.outcome, 'interrupted');
  });

  it('does nothing when no run is open', async () => {
    const rig = await queueRig();
    rig.reviews(1);
    assert.deepEqual(recoverInterruptedRuns(rig.store, log), { requeued: [], escalated: [] });
  });
});
