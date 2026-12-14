import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { CommandFailedError } from '../src/exec.js';
import { JobSnapshotError } from '../src/runs/errors.js';
import { createLogger } from '../src/log.js';
import { BARTLEBY_RUN_LIMIT, CLOSED_RUN_GRACE_MS, RunQueue } from '../src/queue/queue.js';
import { EngineSettingsCache } from '../src/settings-cache.js';
import { HEAD_MOVED_DELAY_MS, START_FAILURE_LIMIT, TRANSIENT_DELAY_MS } from '../src/queue/start-errors.js';
import { MrHeadMovedError } from '../src/workspace/errors.js';
import { queueRig, settle } from './support/queue-rig.js';
import { AD_HOC_MD } from './support/run-rig.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

const gitFailure = (): CommandFailedError =>
  new CommandFailedError('git', ['fetch'], {
    code: 128,
    signal: null,
    stdout: '',
    stderr: 'unreachable',
    timedOut: false,
    aborted: false,
    overflowed: false,
  });

describe('run queue dispatch', () => {
  it('starts only as many runs as the Mac limit and starts the next when one ends', async () => {
    const rig = await queueRig({ macLimit: 2 });
    const [a, , c] = [rig.reviews(1), rig.reviews(2), rig.reviews(3)];
    await rig.queue.pump();
    assert.equal(rig.mac.requests.length, 2);
    assert.equal(rig.queue.running().mac, 2);
    assert.equal(rig.store.tasks.get(c.handle).status, 'new');
    rig.store.tasks.close(a.handle, 'done-auto');
    rig.mac.finish(a.handle, rig.mac.report('reported'));
    await settle();
    assert.equal(rig.mac.requests.length, 3);
    assert.equal(rig.mac.requests[2]?.task.handle, c.handle);
  });

  it('applies a changed Mac limit on the next pump', async () => {
    const rig = await queueRig({ macLimit: 2 });
    rig.reviews(1);
    await rig.queue.pump();
    assert.equal(rig.mac.requests.length, 1);
    rig.limit.mac = 1;
    await rig.settings.refresh();
    rig.reviews(2);
    await rig.queue.pump();
    assert.equal(rig.mac.requests.length, 1);
    rig.limit.mac = 3;
    await rig.settings.refresh();
    await rig.queue.pump();
    assert.equal(rig.mac.requests.length, 2);
  });

  it('keeps the hosts independent of each other', async () => {
    const rig = await queueRig({ macLimit: 2 });
    rig.adHoc(1, { run_host: 'bartleby' });
    rig.adHoc(2, { run_host: 'bartleby' });
    rig.reviews(1);
    await rig.queue.pump();
    assert.equal(rig.bartleby.requests.length, 1);
    assert.equal(rig.mac.requests.length, 1);
    assert.deepEqual(rig.queue.running(), { mac: 1, bartleby: 1 });
  });

  it('runs one Bartleby task at a time whatever the Mac limit is', async () => {
    const rig = await queueRig({ macLimit: 4 });
    assert.equal(BARTLEBY_RUN_LIMIT, 1);
    const first = rig.adHoc(1, { run_host: 'bartleby' });
    const second = rig.adHoc(2, { run_host: 'bartleby' });
    await rig.queue.pump();
    await rig.queue.pump();
    assert.equal(rig.bartleby.requests.length, 1);
    assert.equal(rig.store.tasks.get(second.handle).status, 'new');
    rig.store.tasks.close(first.handle, 'done-auto');
    rig.bartleby.finish(first.handle, rig.bartleby.report('reported'));
    await settle();
    assert.equal(rig.bartleby.requests.length, 2);
    assert.equal(rig.bartleby.requests[1]?.task.handle, second.handle);
    assert.equal(rig.queue.running().bartleby, 1);
  });

  it('holds an agent task until it is approved', async () => {
    const rig = await queueRig();
    const task = rig.adHoc(1, { created_by: 'agent' });
    await rig.queue.pump();
    assert.equal(rig.mac.requests.length, 0);
    rig.store.tasks.approve(task.handle);
    rig.queue.wake();
    await settle();
    assert.equal(rig.mac.requests.length, 1);
  });

  it('runs a task Mike created on the first pump', async () => {
    const rig = await queueRig();
    rig.adHoc(1);
    await rig.queue.pump();
    assert.equal(rig.mac.requests.length, 1);
    assert.equal(rig.mac.requests[0]?.job.key, 'ad-hoc');
    assert.equal(rig.mac.requests[0]?.isRetry, false);
  });

  it('sends an ad-hoc task that asks for Bartleby to the Bartleby launcher with the ad-hoc job', async () => {
    const rig = await queueRig();
    rig.adHoc(1, { run_host: 'bartleby' });
    await rig.queue.pump();
    assert.equal(rig.mac.requests.length, 0);
    assert.equal(rig.bartleby.requests.length, 1);
    assert.equal(rig.bartleby.requests[0]?.job.key, 'ad-hoc');
  });

  it('leaves a Bartleby task new and warns once when no Bartleby launcher exists', async () => {
    const rig = await queueRig();
    const { queue } = rig.build(rig.store, { mac: rig.mac });
    const task = rig.adHoc(1, { run_host: 'bartleby' });
    for (let i = 0; i < 3; i++) await queue.pump();
    assert.equal(rig.store.tasks.get(task.handle).status, 'new');
    assert.equal(rig.mac.requests.length, 0);
    assert.equal(rig.logged('warn', /No bartleby launcher/), 1);
  });

  it('skips a host whose launcher reports a reason, leaves its tasks new and logs once', async () => {
    const rig = await queueRig();
    rig.bartleby.readyReason = 'Bartleby is unreachable';
    const task = rig.adHoc(1, { run_host: 'bartleby' });
    rig.reviews(1);
    for (let i = 0; i < 3; i++) await rig.queue.pump();
    assert.equal(rig.bartleby.requests.length, 0);
    assert.equal(rig.store.tasks.get(task.handle).status, 'new');
    assert.equal(rig.mac.requests.length, 1);
    assert.equal(rig.logged('error', /Bartleby is unreachable/), 1);
    rig.bartleby.readyReason = null;
    await rig.queue.pump();
    assert.equal(rig.bartleby.requests.length, 1);
  });

  it('does not dispatch a top-level Rebases task and adds no note', async () => {
    const rig = await queueRig();
    const task = rig.store.tasks.create({ job: 'rebases', ref: 'g/p!9', subject: 's', created_by: 'job' });
    for (let i = 0; i < 3; i++) await rig.queue.pump();
    assert.equal(rig.mac.requests.length + rig.bartleby.requests.length, 0);
    const after = rig.store.tasks.get(task.handle);
    assert.equal(after.status, 'new');
    assert.equal(after.notes, '');
  });

  it('escalates a task whose host the job does not allow', async () => {
    const rig = await queueRig();
    const task = rig.store.tasks.create({
      job: 'reviews',
      ref: 'g/p!5',
      subject: 's',
      created_by: 'job',
      run_host: 'bartleby',
    });
    await rig.queue.pump();
    const after = rig.store.tasks.get(task.handle);
    assert.equal(after.status, 'needs feedback');
    assert.match(after.notes, /cannot run there/);
    assert.equal(rig.bartleby.requests.length, 0);
  });

  it('notes once that a job without a valid job.md cannot run yet', async () => {
    const rig = await queueRig({ files: { 'jobs/ad-hoc/job.md': AD_HOC_MD } });
    const task = rig.reviews(1);
    for (let i = 0; i < 3; i++) await rig.queue.pump();
    const after = rig.store.tasks.get(task.handle);
    assert.equal(after.status, 'new');
    assert.equal(rig.mac.requests.length, 0);
    const notes = after.notes.match(/Friday cannot run this task yet: the reviews job has no valid job\.md\./g);
    assert.equal(notes?.length, 1);
  });

  it('passes isRetry when the last run was interrupted', async () => {
    const rig = await queueRig();
    const task = rig.reviews(1);
    const run = rig.store.runs.start({
      task: task.handle,
      host: 'mac',
      folder: '/x',
      job_commit: 'abcdef0123',
      job_folder_dirty: false,
    });
    rig.store.runs.end(run.id, { outcome: 'interrupted' });
    rig.store.tasks.requeue(task.handle);
    await rig.queue.pump();
    assert.equal(rig.mac.requests[0]?.isRetry, true);
  });
});

describe('run queue start failures', () => {
  it('defers a moved head without a note, releases it after the delay', async () => {
    const rig = await queueRig();
    const task = rig.reviews(1);
    await rig.queue.pump();
    rig.mac.fail(task.handle, new MrHeadMovedError('a', 'b'));
    await settle();
    assert.equal(rig.store.tasks.get(task.handle).notes, '');
    await rig.clock.advance(HEAD_MOVED_DELAY_MS - 60_000);
    await rig.queue.pump();
    assert.equal(rig.mac.requests.length, 1);
    await rig.clock.advance(60_000);
    await rig.queue.pump();
    assert.equal(rig.mac.requests.length, 2);
  });

  it('releases a moved head at once when the prompt changes', async () => {
    const rig = await queueRig();
    const task = rig.reviews(1);
    await rig.queue.pump();
    rig.mac.fail(task.handle, new MrHeadMovedError('a', 'b'));
    await settle();
    await rig.queue.pump();
    assert.equal(rig.mac.requests.length, 1);
    rig.store.tasks.setPrompt(task.handle, 'new head');
    await rig.queue.pump();
    assert.equal(rig.mac.requests.length, 2);
  });

  it('escalates after three transient start failures in a row', async () => {
    const rig = await queueRig();
    const task = rig.reviews(1);
    for (let i = 1; i <= START_FAILURE_LIMIT; i++) {
      await rig.queue.pump();
      assert.equal(rig.mac.requests.length, i);
      rig.mac.fail(task.handle, gitFailure());
      await settle();
      if (i < START_FAILURE_LIMIT) {
        assert.equal(rig.store.tasks.get(task.handle).status, 'new');
        await rig.clock.advance(TRANSIENT_DELAY_MS);
      }
    }
    const after = rig.store.tasks.get(task.handle);
    assert.equal(after.status, 'needs feedback');
    assert.match(after.notes, /Friday could not start the run 3 times\./);
  });

  it('does not retry a transient failure before its delay', async () => {
    const rig = await queueRig();
    const task = rig.reviews(1);
    await rig.queue.pump();
    rig.mac.fail(task.handle, gitFailure());
    await settle();
    await rig.clock.advance(TRANSIENT_DELAY_MS - 1000);
    await rig.queue.pump();
    assert.equal(rig.mac.requests.length, 1);
  });

  it('escalates a failure that cannot clear itself', async () => {
    const rig = await queueRig();
    const task = rig.reviews(1);
    await rig.queue.pump();
    rig.mac.fail(task.handle, new JobSnapshotError('x'));
    await settle();
    const after = rig.store.tasks.get(task.handle);
    assert.equal(after.status, 'needs feedback');
    assert.match(after.notes, /The run could not start: x/);
  });

  it('starts the failure count again after a run starts', async () => {
    const rig = await queueRig();
    const task = rig.reviews(1);
    for (let i = 0; i < 2; i++) {
      await rig.queue.pump();
      rig.mac.fail(task.handle, gitFailure());
      await settle();
      await rig.clock.advance(TRANSIENT_DELAY_MS);
    }
    await rig.queue.pump();
    rig.mac.finish(task.handle, rig.mac.report('reported'));
    await settle();
    for (let i = 0; i < 2; i++) {
      await rig.clock.advance(TRANSIENT_DELAY_MS);
      await rig.queue.pump();
      rig.mac.fail(task.handle, gitFailure());
      await settle();
    }
    assert.equal(rig.store.tasks.get(task.handle).status, 'new');
  });
});

describe('run queue aborts before a run starts', () => {
  for (const reason of ['cancelled', 'shutdown'] as const) {
    it(`adds no deferral or failure when a ${reason} abort makes the start throw`, async () => {
      const rig = await queueRig();
      rig.mac.ignoreAbort = true;
      const task = rig.reviews(1);
      await rig.queue.pump();
      rig.queue.abortAll(reason);
      rig.mac.fail(task.handle, gitFailure());
      await settle();
      assert.equal(rig.store.tasks.get(task.handle).status, 'new');
      assert.equal(rig.store.tasks.get(task.handle).notes, '');
      rig.mac.ignoreAbort = false;
      await rig.queue.pump();
      assert.equal(rig.mac.requests.length, 2);
    });
  }

  it('escalates a stopped task whose start throws after the stop', async () => {
    const rig = await queueRig();
    rig.mac.ignoreAbort = true;
    const task = rig.reviews(1);
    await rig.queue.pump();
    rig.queue.abortAll('stop');
    rig.mac.fail(task.handle, gitFailure());
    await settle();
    const after = rig.store.tasks.get(task.handle);
    assert.equal(after.status, 'needs feedback');
    assert.ok(after.notes.includes('Stopped by Mike.'));
  });
});

describe('run queue active runs', () => {
  it('leaves a budget-cap report alone and does not pause', async () => {
    const rig = await queueRig();
    const task = rig.reviews(1);
    await rig.queue.pump();
    rig.store.tasks.escalate(task.handle, 'budget');
    rig.mac.finish(task.handle, rig.mac.report('budget_cap', { costUsd: 5.03 }));
    await settle();
    assert.equal(rig.store.tasks.get(task.handle).status, 'needs feedback');
    assert.equal(rig.controls.view().state, 'running');
    assert.equal(rig.store.engine.get().usage_paused_until, null);
  });

  it('aborts a run whose task closed more than the grace period ago', async () => {
    const rig = await queueRig();
    const task = rig.reviews(1);
    await rig.queue.pump();
    rig.store.tasks.close(task.handle, 'done-auto');
    await rig.clock.advance(CLOSED_RUN_GRACE_MS - 10_000);
    await rig.queue.pump();
    assert.equal(rig.mac.requests[0]?.signal.aborted, false);
    await rig.clock.advance(CLOSED_RUN_GRACE_MS);
    await rig.queue.pump();
    assert.equal(rig.mac.requests[0]?.signal.aborted, true);
    assert.equal(rig.mac.requests[0]?.signal.reason, 'cancelled');
  });

  it('aborts the named runs at once with stopTasks', async () => {
    const rig = await queueRig();
    const a = rig.reviews(1);
    rig.reviews(2);
    await rig.queue.pump();
    rig.queue.stopTasks([a.handle]);
    assert.equal(rig.mac.requests[0]?.signal.reason, 'cancelled');
    assert.equal(rig.mac.requests[1]?.signal.aborted, false);
  });

  it('aborts every run with shutdown on stop and resolves after both end', async () => {
    const rig = await queueRig();
    rig.reviews(1);
    rig.adHoc(1, { run_host: 'bartleby' });
    await rig.queue.pump();
    assert.equal(rig.queue.activeHandles().length, 2);
    await rig.queue.stop();
    assert.deepEqual(
      [...rig.mac.requests, ...rig.bartleby.requests].map((r): unknown => r.signal.reason),
      ['shutdown', 'shutdown'],
    );
    assert.equal(rig.queue.activeHandles().length, 0);
  });

  it('starts nothing after stop', async () => {
    const rig = await queueRig();
    await rig.queue.stop();
    rig.reviews(1);
    await rig.queue.pump();
    assert.equal(rig.mac.requests.length, 0);
  });

  it('logs unavailable settings once and starts nothing', async () => {
    const rig = await queueRig();
    const lines: string[] = [];
    const log = createLogger({ name: 't', sink: (l) => lines.push(l) });
    const empty = new EngineSettingsCache({ load: () => Promise.reject(new Error('nope')), log });
    await empty.refresh();
    const queue = new RunQueue({
      store: rig.store,
      jobs: rig.lib.library,
      settings: empty,
      clock: rig.clock,
      log,
      launchers: { mac: rig.mac },
    });
    rig.reviews(1);
    await queue.pump();
    await queue.pump();
    assert.equal(rig.mac.requests.length, 0);
    assert.equal(lines.filter((l) => l.includes('Engine settings are unavailable')).length, 1);
  });
});
