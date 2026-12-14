import assert from 'node:assert/strict';
import fs from 'node:fs';
import { afterEach, describe, it } from 'node:test';
import { GitLabRateLimitedError } from '../src/gitlab/errors.js';
import { TokenMissingError } from '../src/credentials/tokens.js';
import { runCycle } from '../src/scheduler/cycle.js';
import { InvalidFindingError, PrecheckMissingError } from '../src/scheduler/errors.js';
import { applyFindings } from '../src/scheduler/findings.js';
import type { Finding, Precheck } from '../src/scheduler/types.js';
import { encodePromptValues } from '../src/runs/prompt.js';
import { schedulerRig } from './support/scheduler-rig.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

const finding = (over: Partial<Finding> = {}): Finding => ({
  ref: 'metarouter/ion!4657',
  subject: 'Add retries',
  facts: 'head abc1234',
  values: { mr_url: 'https://example.invalid/mr', head_sha: 'abc1234' },
  seen: { key: 'metarouter/ion!4657', value: 'abc1234' },
  ...over,
});

async function cycle(rig: Awaited<ReturnType<typeof schedulerRig>>): Promise<ReturnType<typeof runCycle>> {
  const job = rig.lib.library.job('reviews');
  assert.ok(job);
  return runCycle(rig.deps, job, rig.clock.now(), new AbortController().signal);
}

describe('runCycle', () => {
  it('creates a task from a finding and then reports a quiet cycle', async () => {
    const rig = await schedulerRig({ precheck: () => Promise.resolve({ findings: [finding()] }) });
    const first = await cycle(rig);
    assert.equal(first.outcome, 'work');
    assert.equal(first.created, 1);
    const task = rig.lib.store.tasks.listRunnable()[0];
    assert.ok(task);
    assert.equal(task.prompt, encodePromptValues(finding().values));
    const before = task.updated_at;
    const second = await cycle(rig);
    assert.equal(second.outcome, 'quiet');
    assert.equal(second.unchanged, 1);
    assert.equal(rig.lib.store.tasks.get(task.handle).updated_at, before);
  });

  it('updates the open task when the seen value changes', async () => {
    let head = 'abc1234';
    const rig = await schedulerRig({
      precheck: () => Promise.resolve({ findings: [finding({ seen: { key: 'metarouter/ion!4657', value: head } })] }),
    });
    await cycle(rig);
    head = 'def5678';
    const report = await cycle(rig);
    assert.equal(report.outcome, 'work');
    assert.equal(report.updated, 1);
    assert.equal(report.created, 0);
  });

  it('skips a closed task with the same value but creates a new one for a new value', async () => {
    let head = 'abc1234';
    const rig = await schedulerRig({
      precheck: () => Promise.resolve({ findings: [finding({ seen: { key: 'metarouter/ion!4657', value: head } })] }),
    });
    await cycle(rig);
    const task = rig.lib.store.tasks.listOpen('reviews')[0];
    assert.ok(task);
    rig.lib.store.tasks.close(task.handle, 'done');
    assert.equal((await cycle(rig)).outcome, 'quiet');
    head = 'def5678';
    assert.equal((await cycle(rig)).created, 1);
  });

  it('refuses a finding with a placeholder the job does not own and writes nothing', async () => {
    const rig = await schedulerRig({
      precheck: () => Promise.resolve({ findings: [finding({ values: { task_name: 'x' } })] }),
    });
    const report = await cycle(rig);
    assert.equal(report.outcome, 'failed');
    assert.deepEqual(
      rig.lib.store.tasks.listOpen('reviews').map((t) => t.name.split(' ')[0] + ' ' + t.name.split(' ')[1]),
      ['Precheck failed'],
    );
  });

  it('refuses a finding for a repo outside the settings', async () => {
    const rig = await schedulerRig();
    const job = rig.lib.library.job('reviews');
    assert.ok(job);
    assert.throws(
      () => applyFindings(rig.lib.store, job, rig.deps.settings.current().repos, [finding({ ref: 'other/repo!1' })]),
      InvalidFindingError,
    );
    assert.equal(rig.lib.store.tasks.listOpen('reviews').length, 0);
  });

  it('raises an item when the job has no precheck in code', async () => {
    const rig = await schedulerRig({ prechecks: {} });
    const report = await cycle(rig);
    assert.equal(report.outcome, 'failed');
    assert.equal(report.error, new PrecheckMissingError('reviews').message);
    assert.equal(rig.lib.store.tasks.listNeedsMe().filter((t) => t.job === 'reviews').length, 1);
  });

  it('hands the recorded findings to the after step', async () => {
    let seen = 0;
    const rig = await schedulerRig({
      precheck: () =>
        Promise.resolve({
          findings: [finding()],
          after: (recorded) => {
            seen = recorded.length;
            assert.match(recorded[0]?.task.handle ?? '', /^tk_/);
            return Promise.resolve();
          },
        }),
    });
    await cycle(rig);
    assert.equal(seen, 1);
  });

  it('times out a precheck that never finishes', async () => {
    const rig = await schedulerRig({ precheck: () => new Promise(() => undefined) });
    const pending = cycle(rig);
    await rig.clock.advance(5 * 60_000);
    const report = await pending;
    assert.equal(report.outcome, 'failed');
    assert.match(report.error ?? '', /did not finish/);
  });

  it('asks GitLab for the user once across cycles', async () => {
    const rig = await schedulerRig();
    await cycle(rig);
    await cycle(rig);
    await cycle(rig);
    assert.equal(rig.fake.calls.filter((c) => c.path === 'user' || c.path.endsWith('/user')).length, 1);
  });

  it('stores no copy of the job schedule', async () => {
    const rig = await schedulerRig({ precheck: () => Promise.resolve({ findings: [finding()] }) });
    await cycle(rig);
    assert.ok(!fs.readFileSync(rig.lib.file).includes('0 8 * * 1-5'));
  });
});

describe('quiet cycles', () => {
  it('launch nothing on the second cycle when GitLab has not changed', async () => {
    const launches: string[] = [];
    const rig = await schedulerRig({
      precheck: () => Promise.resolve({ findings: [finding()] }),
      onCycle: (r) => {
        if (r.outcome !== 'work') return;
        for (const task of rig.lib.store.tasks.listRunnable()) {
          launches.push(task.handle);
          rig.lib.store.tasks.close(task.handle, 'done-auto');
        }
      },
    });
    const job = rig.lib.library.job('reviews');
    assert.ok(job);
    const stop = new AbortController().signal;
    rig.deps.onCycle?.(await runCycle(rig.deps, job, rig.clock.now(), stop));
    rig.deps.onCycle?.(await runCycle(rig.deps, job, rig.clock.now(), stop));
    assert.equal(launches.length, 1);
    assert.equal(rig.reports.length, 2);
    assert.equal(rig.reports[1]?.outcome, 'quiet');
    assert.equal(rig.lib.store.tasks.listOpen('reviews').length, 0);
  });
});

describe('cycle failure items', () => {
  const failing =
    (err: () => Error): Precheck =>
    () =>
      Promise.reject(err());

  it('opens an item for a rate limit only at the third failure in a row', async () => {
    const rig = await schedulerRig({ precheck: failing(() => new GitLabRateLimitedError(new Date(0))) });
    const needs = (): number => rig.lib.store.tasks.listNeedsMe().filter((t) => t.job === 'reviews').length;
    await cycle(rig);
    await cycle(rig);
    assert.equal(needs(), 0);
    await cycle(rig);
    assert.equal(needs(), 1);
  });

  it('shares one access item across jobs and closes it on a good cycle', async () => {
    let bad = true;
    const rig = await schedulerRig({
      precheck: () => (bad ? Promise.reject(new TokenMissingError('gitlab')) : Promise.resolve({ findings: [] })),
    });
    await cycle(rig);
    await cycle(rig);
    const items = rig.lib.store.tasks.listOpen().filter((t) => t.ref === 'gitlab-access');
    assert.equal(items.length, 1);
    bad = false;
    await cycle(rig);
    assert.equal(rig.lib.store.tasks.listOpen().filter((t) => t.ref === 'gitlab-access').length, 0);
  });

  it('notes only a changed message and closes after a good cycle, even after a restart', async () => {
    let message = 'boom';
    let bad = true;
    const rig = await schedulerRig({
      precheck: () => (bad ? Promise.reject(new Error(message)) : Promise.resolve({ findings: [] })),
    });
    await cycle(rig);
    const item = rig.lib.store.tasks.listOpen('reviews')[0];
    assert.ok(item);
    await cycle(rig);
    const notes = rig.lib.store.tasks.get(item.handle).notes;
    await cycle(rig);
    assert.equal(rig.lib.store.tasks.get(item.handle).notes, notes);
    message = 'bang';
    await cycle(rig);
    assert.notEqual(rig.lib.store.tasks.get(item.handle).notes, notes);
    bad = false;
    const { CycleFailureItems } = await import('../src/scheduler/failure-items.js');
    rig.deps.failures = new CycleFailureItems(rig.lib.store, rig.deps.log);
    await cycle(rig);
    const closed = rig.lib.store.tasks.get(item.handle);
    assert.equal(closed.status, 'done-auto');
    assert.match(closed.notes, /The precheck ran cleanly again\./);
  });
});
