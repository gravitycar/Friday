import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { TICK_MS } from '../src/scheduler/scheduler.js';
import { WEEKDAY_MD, schedulerRig } from './support/scheduler-rig.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

const MD = 'jobs/reviews/job.md';

describe('Scheduler', () => {
  it('runs a cycle when the cron line is due in the job time zone', async () => {
    const rig = await schedulerRig();
    await rig.scheduler.tick();
    await rig.clock.setTime('2026-12-14T15:59:55.000Z');
    await rig.scheduler.tick();
    await rig.scheduler.idle();
    assert.equal(rig.reports.length, 0);
    await rig.clock.setTime('2026-12-14T16:00:00.000Z');
    await rig.scheduler.tick();
    await rig.scheduler.idle();
    assert.equal(rig.reports.length, 1);
    assert.equal(rig.reports[0]?.due, '2026-12-14T16:00:00.000Z');
    assert.equal(rig.reports[0]?.outcome, 'quiet');
  });

  it('catches up a slot missed within the window on the first tick', async () => {
    const rig = await schedulerRig({ start: '2026-12-14T16:10:00.000Z' });
    await rig.scheduler.tick();
    await rig.scheduler.idle();
    assert.equal(rig.reports.length, 1);
    assert.equal(rig.scheduler.status()[0]?.next_due, '2026-12-15T16:00:00.000Z');
  });

  it('does not catch up a slot older than the window', async () => {
    const rig = await schedulerRig({ start: '2026-12-14T16:40:00.000Z' });
    await rig.scheduler.tick();
    await rig.scheduler.idle();
    assert.equal(rig.reports.length, 0);
    assert.equal(rig.scheduler.status()[0]?.next_due, '2026-12-15T16:00:00.000Z');
  });

  it('applies a schedule edit from the next tick', async () => {
    const rig = await schedulerRig();
    await rig.scheduler.tick();
    await rig.lib.write(MD, WEEKDAY_MD.replace('"0 8 * * 1-5"', '"30 7 * * 1-5"'));
    await rig.lib.library.refresh();
    await rig.scheduler.tick();
    await rig.clock.setTime('2026-12-14T15:30:00.000Z');
    await rig.scheduler.tick();
    await rig.scheduler.idle();
    assert.equal(rig.reports.length, 1);
    await rig.clock.setTime('2026-12-14T16:00:00.000Z');
    await rig.scheduler.tick();
    await rig.scheduler.idle();
    assert.equal(rig.reports.length, 1);
  });

  it('applies a time zone edit from the next tick', async () => {
    const rig = await schedulerRig();
    await rig.scheduler.tick();
    await rig.lib.write(MD, WEEKDAY_MD.replace("'America/Los_Angeles'", "'America/New_York'"));
    await rig.lib.library.refresh();
    await rig.scheduler.tick();
    assert.equal(rig.scheduler.status()[0]?.next_due, '2026-12-15T13:00:00.000Z');
    assert.equal(rig.reports.length, 0);
  });

  it('keeps the old schedule through a bad edit', async () => {
    const rig = await schedulerRig();
    await rig.scheduler.tick();
    await rig.lib.write(MD, WEEKDAY_MD.replace('"0 8 * * 1-5"', '"61 8 * * 1-5"'));
    await rig.lib.library.refresh();
    await rig.clock.setTime('2026-12-14T16:00:00.000Z');
    await rig.scheduler.tick();
    await rig.scheduler.idle();
    assert.equal(rig.reports.length, 1);
  });

  it('stops cycles when a job is disabled and waits for the next slot on re-enable', async () => {
    const rig = await schedulerRig();
    await rig.scheduler.tick();
    await rig.lib.write(MD, WEEKDAY_MD.replace('enabled: true', 'enabled: false'));
    await rig.lib.library.refresh();
    for (let h = 0; h < 72; h += 1) {
      await rig.clock.advance(3_600_000);
      await rig.scheduler.tick();
    }
    await rig.scheduler.idle();
    assert.equal(rig.reports.length, 0);
    assert.equal(rig.scheduler.status()[0]?.next_due, null);
    await rig.lib.write(MD, WEEKDAY_MD);
    await rig.lib.library.refresh();
    await rig.scheduler.tick();
    await rig.scheduler.idle();
    assert.equal(rig.reports.length, 0);
    assert.ok(rig.scheduler.status()[0]?.next_due !== null);
  });

  it('starts no cycle while the engine is paused or stopped', async () => {
    const rig = await schedulerRig();
    await rig.scheduler.tick();
    rig.lib.store.engine.setControl('paused');
    await rig.clock.setTime('2026-12-14T16:00:00.000Z');
    await rig.scheduler.tick();
    rig.lib.store.engine.setControl('stopped');
    await rig.clock.setTime('2026-12-15T16:00:00.000Z');
    await rig.scheduler.tick();
    await rig.scheduler.idle();
    assert.equal(rig.reports.length, 0);
  });

  it('collapses skipped slots and drops slots outside the window', async () => {
    const rig = await schedulerRig({ md: WEEKDAY_MD.replace('"0 8 * * 1-5"', '"*/10 7-17 * * 1-5"') });
    await rig.scheduler.tick();
    await rig.clock.advance(60 * 60_000);
    await rig.scheduler.tick();
    await rig.scheduler.idle();
    assert.equal(rig.reports.length, 1);
    await rig.clock.advance(14 * 60 * 60_000);
    await rig.scheduler.tick();
    await rig.scheduler.idle();
    assert.equal(rig.reports.length, 1);
    assert.ok(rig.lines.some((l) => l['msg'] === 'missed cycle skipped'));
  });

  it('never overlaps cycles of one job', async () => {
    let release: () => void = () => undefined;
    const rig = await schedulerRig({
      md: WEEKDAY_MD.replace('"0 8 * * 1-5"', '"*/2 7-17 * * 1-5"'),
      precheck: () =>
        new Promise((resolve) => {
          release = () => resolve({ findings: [] });
        }),
    });
    await rig.scheduler.tick();
    await rig.clock.advance(2 * 60_000);
    await rig.scheduler.tick();
    await rig.clock.advance(2 * 60_000);
    await rig.scheduler.tick();
    assert.equal(rig.calls.count, 1);
    assert.ok(rig.lines.some((l) => l['msg'] === 'previous cycle still running'));
    release();
    await rig.scheduler.idle();
  });

  it('ignores jobs without a good file and unscheduled jobs', async () => {
    const rig = await schedulerRig({ start: '2026-12-14T16:00:00.000Z' });
    await rig.lib.remove(MD);
    await rig.lib.makeLibrary().refresh();
    assert.deepEqual(
      rig.scheduler.status().map((s) => s.job),
      ['reviews', 'mr-comments', 'pipelines', 'rebases'],
    );
  });

  it('aborts a running precheck on stop without raising an item', async () => {
    let aborted = false;
    const rig = await schedulerRig({
      start: '2026-12-14T16:00:00.000Z',
      precheck: (ctx) =>
        new Promise((_, reject) => {
          ctx.signal.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('aborted'));
          });
        }),
    });
    rig.scheduler.start();
    await rig.clock.advance(1);
    await rig.scheduler.stop();
    assert.equal(aborted, true);
    assert.deepEqual(
      rig.lib.store.tasks.listNeedsMe().filter((t) => t.job === 'reviews'),
      [],
    );
  });

  it('keeps ticking when the cycle listener throws', async () => {
    const rig = await schedulerRig({
      start: '2026-12-14T16:00:00.000Z',
      onCycle: () => {
        throw new Error('listener broke');
      },
    });
    await rig.scheduler.tick();
    await rig.scheduler.idle();
    assert.ok(rig.lines.some((l) => l['msg'] === 'cycle listener failed' && l['level'] === 'error'));
    await rig.clock.advance(TICK_MS);
    await rig.scheduler.tick();
  });
});
