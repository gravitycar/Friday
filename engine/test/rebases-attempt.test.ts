import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { MAX_WAVES, REBASE_MAX_POLLS, REBASE_POLL_MS } from '../src/jobs/rebases/attempt.js';
import { promptValues } from '../src/runs/prompt.js';
import {
  ION,
  SHA_NEW,
  SHA_OLD,
  conflicting,
  detailSteps,
  instantSleep,
  mr,
  rebasesCtx,
  rebasesGitLab,
  rowsOf,
  runRebases,
} from './support/rebases.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

const REF5 = `${ION}!5`;
const inProgress = { rebase_in_progress: true };

function setup(mrs: Parameters<typeof rebasesGitLab>[0], mode: 'live' | 'dry-run' = 'live', signal?: AbortSignal) {
  const g = rebasesGitLab(mrs);
  const c = rebasesCtx({ fake: g.fake, mode, ...(signal === undefined ? {} : { signal }) });
  return { ...g, ...c };
}

describe('attemptRebases constants', () => {
  it('polls every 3 seconds for 20 polls in at most 3 waves', () => {
    assert.equal(REBASE_POLL_MS, 3_000);
    assert.equal(REBASE_MAX_POLLS, 20);
    assert.equal(MAX_WAVES, 3);
  });
});

describe('attemptRebases when GitLab rebases', () => {
  it('sends one rebase_mr and closes the task done-auto when the head changed', async () => {
    const s = setup([conflicting(5)]);
    detailSteps(s.state, REF5, [{}, {}, inProgress, { sha: SHA_NEW }]);
    const sleeper = instantSleep();
    await runRebases(s, sleeper.sleep);
    assert.deepEqual(s.state.rebasePuts, [REF5]);
    assert.deepEqual(
      s.fake.writes().map((w) => [w.method, w.path, w.body]),
      [['PUT', 'projects/metarouter%2Fion/merge_requests/5/rebase', undefined]],
    );
    assert.equal(s.store.tasks.listOpen('rebases').length, 0);
    assert.deepEqual(sleeper.calls, [REBASE_POLL_MS, REBASE_POLL_MS]);
  });

  it('records a done row with no run and notes the new head', async () => {
    const s = setup([conflicting(5)]);
    detailSteps(s.state, REF5, [{}, {}, { sha: SHA_NEW }]);
    const { applied } = await runRebases(s);
    const handle = applied.recorded[0]?.task.handle ?? '';
    const task = s.store.tasks.get(handle);
    assert.equal(task.status, 'done-auto');
    assert.match(task.notes, /GitLab rebased feat-5 onto master; the head is now bbbbbbbb\./);
    assert.deepEqual(rowsOf(s.store, handle), ['rebase_mr:done']);
    assert.equal(s.store.actions.forTask(handle)[0]?.run_started_at, null);
    assert.equal(s.store.tasks.children(handle).length, 0);
  });

  it('does not re-attempt the same head on a second cycle', async () => {
    const s = setup([conflicting(5)]);
    detailSteps(s.state, REF5, [{}, {}, { sha: SHA_NEW }]);
    await runRebases(s);
    const second = await runRebases(s);
    assert.equal(second.applied.recorded.length, 0);
    assert.equal(second.applied.unchanged, 1);
    assert.deepEqual(s.state.rebasePuts, [REF5]);
  });
});

describe('attemptRebases re-reads the merge request before acting', () => {
  const cases: [string, Parameters<typeof detailSteps>[2]][] = [
    ['the head changed', [{ sha: SHA_NEW }]],
    ['the conflict is gone', [{ has_conflicts: false, status: 'mergeable' }]],
  ];
  for (const [name, steps] of cases) {
    it(`closes done-auto without a rebase or a child when ${name}`, async () => {
      const s = setup([conflicting(5)]);
      detailSteps(s.state, REF5, steps);
      const { applied } = await runRebases(s);
      const t = s.store.tasks.get(applied.recorded[0]?.task.handle ?? '');
      assert.equal(t.status, 'done-auto');
      assert.match(t.notes, /GitLab no longer reports a conflict/);
      assert.deepEqual(s.state.rebasePuts, []);
      assert.equal(s.fake.writes().length, 0);
      assert.equal(s.store.tasks.children(t.handle).length, 0);
      assert.deepEqual(rowsOf(s.store, t.handle), []);
    });
  }
});

describe('attemptRebases when GitLab is still checking the merge status', () => {
  for (const status of ['checking', 'unchecked']) {
    it(`requeues the task, rebases nothing, and acts next cycle once the conflict settles (${status})`, async () => {
      const s = setup([conflicting(5)]);
      detailSteps(s.state, REF5, [{ status }]);
      const first = await runRebases(s);
      const t = s.store.tasks.get(first.applied.recorded[0]?.task.handle ?? '');
      assert.equal(t.status, 'new');
      assert.equal(t.closed_at, null);
      assert.match(t.notes, /still checking the merge status; trying again next cycle/);
      assert.deepEqual(s.state.rebasePuts, []);
      detailSteps(s.state, REF5, []);
      const second = await runRebases(s);
      assert.equal(second.applied.recorded.length, 1);
      assert.deepEqual(s.state.rebasePuts, [REF5]);
    });
  }

  it('keeps a stacked child whose status GitLab reset after the parent rebased', async () => {
    const A = `${ION}!1`;
    const B = `${ION}!2`;
    const s = setup([
      conflicting(1, { source_branch: 'feat-a' }),
      conflicting(2, { source_branch: 'feat-b', target_branch: 'feat-a' }),
    ]);
    detailSteps(s.state, A, [{}, {}, { sha: SHA_NEW }]);
    detailSteps(s.state, B, [{ status: 'unchecked' }]);
    await runRebases(s);
    assert.deepEqual(s.state.rebasePuts, [A]);
    const child = s.store.tasks.openFor('rebases', B);
    assert.equal(child?.status, 'new');
    detailSteps(s.state, B, []);
    await runRebases(s);
    assert.deepEqual(s.state.rebasePuts, [A, B]);
    assert.equal(s.store.tasks.children(s.store.tasks.openFor('rebases', B)?.handle ?? '').length, 1);
  });
});

describe('attemptRebases when GitLab cannot rebase', () => {
  it('opens a Bartleby conflict child with the last seen sha and both branches', async () => {
    const s = setup([conflicting(5, { source_branch: 'feat', target_branch: 'main' })]);
    detailSteps(s.state, REF5, [{}, {}, inProgress, { merge_error: 'Rebase failed: conflict in a.ts' }]);
    const { applied } = await runRebases(s);
    const parent = s.store.tasks.get(applied.recorded[0]?.task.handle ?? '');
    assert.equal(parent.status, 'in progress');
    assert.match(parent.notes, /GitLab's rebase failed: Rebase failed: conflict in a\.ts\./);
    const kids = s.store.tasks.children(parent.handle);
    assert.equal(kids.length, 1);
    const child = kids[0];
    assert.ok(child);
    assert.equal(child.name, 'Resolve conflict ion!5, onto main');
    assert.equal(child.run_host, 'bartleby');
    assert.equal(child.status, 'new');
    const v = promptValues(child);
    assert.equal(v['last_seen_sha'], SHA_OLD);
    assert.equal(v['source_branch'], 'feat');
    assert.equal(v['target_branch'], 'main');
    assert.match(v['mr_url'] ?? '', /merge_requests\/5$/);
  });

  it('says GitLab gave no reason when merge_error is empty', async () => {
    const s = setup([conflicting(5)]);
    detailSteps(s.state, REF5, [{}, {}, {}]);
    const { applied } = await runRebases(s);
    assert.match(s.store.tasks.get(applied.recorded[0]?.task.handle ?? '').notes, /GitLab gave no reason/);
  });

  it('judges by the head sha, so a stale merge_error does not block a successful rebase', async () => {
    const s = setup([conflicting(5, { merge_error: 'old failure' })]);
    detailSteps(s.state, REF5, [{}, {}, { sha: SHA_NEW }]);
    const { applied } = await runRebases(s);
    assert.equal(s.store.tasks.get(applied.recorded[0]?.task.handle ?? '').status, 'done-auto');
  });

  it('opens a child without sending a rebase in dry-run', async () => {
    const s = setup([conflicting(5)], 'dry-run');
    const { applied } = await runRebases(s);
    const parent = s.store.tasks.get(applied.recorded[0]?.task.handle ?? '');
    assert.deepEqual(s.state.rebasePuts, []);
    assert.equal(s.fake.writes().length, 0);
    assert.deepEqual(rowsOf(s.store, parent.handle), ['rebase_mr:would']);
    assert.match(parent.notes, /Dry-run: Friday did not start GitLab's rebase/);
    assert.equal(s.store.tasks.children(parent.handle).length, 1);
  });
});

describe('attemptRebases escalations', () => {
  it('escalates with the reason when the gate refuses and opens no child', async () => {
    const s = setup([conflicting(5)]);
    detailSteps(s.state, REF5, [inProgress]);
    const { applied } = await runRebases(s);
    const handle = applied.recorded[0]?.task.handle ?? '';
    const t = s.store.tasks.get(handle);
    assert.equal(t.status, 'needs feedback');
    assert.match(t.notes, /could not start GitLab's rebase: a rebase is already running on this MR/);
    assert.deepEqual(rowsOf(s.store, handle), ['rebase_mr:refused']);
    assert.equal(s.store.tasks.children(handle).length, 0);
    assert.deepEqual(s.state.rebasePuts, []);
  });

  it('escalates when the merge request is no longer open', async () => {
    const s = setup([conflicting(5)]);
    detailSteps(s.state, REF5, [{ state: 'merged' }]);
    const { applied } = await runRebases(s);
    const t = s.store.tasks.get(applied.recorded[0]?.task.handle ?? '');
    assert.equal(t.status, 'needs feedback');
    assert.match(t.notes, /not open/);
  });

  it('escalates after 20 polls when GitLab is still rebasing', async () => {
    const s = setup([conflicting(5)]);
    detailSteps(s.state, REF5, [{}, {}, inProgress]);
    const sleeper = instantSleep();
    const { applied } = await runRebases(s, sleeper.sleep);
    const t = s.store.tasks.get(applied.recorded[0]?.task.handle ?? '');
    assert.equal(t.status, 'needs feedback');
    assert.match(t.notes, /did not finish within 60 seconds/);
    assert.equal(sleeper.calls.length, REBASE_MAX_POLLS);
  });
});

describe('attemptRebases and stacked merge requests', () => {
  const stacked = () => [
    conflicting(1, { source_branch: 'feat-a' }),
    conflicting(2, { source_branch: 'feat-b', target_branch: 'feat-a' }),
  ];

  it('makes a child wait while its parent is handed to Bartleby', async () => {
    const s = setup(stacked());
    detailSteps(s.state, `${ION}!1`, [{}, {}, {}]);
    const { applied } = await runRebases(s);
    assert.deepEqual(s.state.rebasePuts, [`${ION}!1`]);
    const b = applied.recorded.find((r) => r.finding.ref === `${ION}!2`)?.task;
    assert.ok(b);
    const after = s.store.tasks.get(b.handle);
    assert.equal(after.status, 'new');
    assert.match(after.notes, /Waits for .*ion!1.* to finish first/);
  });

  it('attempts the child in a later wave of the same cycle once the parent closes', async () => {
    const s = setup(stacked());
    detailSteps(s.state, `${ION}!1`, [{}, {}, { sha: SHA_NEW }]);
    detailSteps(s.state, `${ION}!2`, [{}, {}, { sha: SHA_NEW }]);
    const { applied } = await runRebases(s);
    assert.deepEqual(s.state.rebasePuts, [`${ION}!1`, `${ION}!2`]);
    for (const r of applied.recorded) assert.equal(s.store.tasks.get(r.task.handle).status, 'done-auto');
  });

  it('does not rebase a dependent again for the same head after it waited a cycle and its child closed', async () => {
    const s = setup(stacked());
    const A = `${ION}!1`;
    const B = `${ION}!2`;
    detailSteps(s.state, A, [{}, {}, {}]);
    detailSteps(s.state, B, [{}, {}, {}]);
    await runRebases(s);
    assert.deepEqual(s.state.rebasePuts, [A]);
    const parentA = s.store.tasks.openFor('rebases', A);
    assert.ok(parentA);
    const childA = s.store.tasks.children(parentA.handle)[0];
    assert.ok(childA);
    s.store.tasks.close(childA.handle, 'done');
    assert.equal(s.store.tasks.openFor('rebases', A), undefined);
    await runRebases(s);
    assert.deepEqual(s.state.rebasePuts, [A, B]);
    const parentB = s.store.tasks.openFor('rebases', B);
    assert.ok(parentB);
    const childB = s.store.tasks.children(parentB.handle)[0];
    assert.ok(childB);
    s.store.tasks.close(childB.handle, 'done');
    const third = await runRebases(s);
    assert.equal(third.applied.recorded.length, 0);
    assert.deepEqual(s.state.rebasePuts, [A, B]);
    assert.equal(s.store.tasks.listOpen('rebases').length, 0);
  });

  it('attempts a child at once when its parent has no open task', async () => {
    const s = setup([mr(1, { source_branch: 'feat-a' }), conflicting(2, { target_branch: 'feat-a' })]);
    detailSteps(s.state, `${ION}!2`, [{}, {}, { sha: SHA_NEW }]);
    await runRebases(s);
    assert.deepEqual(s.state.rebasePuts, [`${ION}!2`]);
  });

  it('attempts independent merge requests in the same wave', async () => {
    const s = setup([conflicting(1), conflicting(2)]);
    detailSteps(s.state, `${ION}!1`, [{}, {}, { sha: SHA_NEW }]);
    detailSteps(s.state, `${ION}!2`, [{}, {}, { sha: SHA_NEW }]);
    const sleeper = instantSleep();
    await runRebases(s, sleeper.sleep);
    assert.deepEqual(s.state.rebasePuts, [`${ION}!1`, `${ION}!2`]);
    assert.equal(sleeper.calls.length, 1);
  });

  it('notes it ran out of waves for a chain longer than three', async () => {
    const s = setup([
      conflicting(1, { source_branch: 'b1' }),
      conflicting(2, { source_branch: 'b2', target_branch: 'b1' }),
      conflicting(3, { source_branch: 'b3', target_branch: 'b2' }),
      conflicting(4, { source_branch: 'b4', target_branch: 'b3' }),
    ]);
    for (const n of [1, 2, 3, 4]) detailSteps(s.state, `${ION}!${n}`, [{}, {}, { sha: SHA_NEW }]);
    const { applied } = await runRebases(s);
    assert.deepEqual(s.state.rebasePuts, [`${ION}!1`, `${ION}!2`, `${ION}!3`]);
    const last = applied.recorded.find((r) => r.finding.ref === `${ION}!4`)?.task;
    assert.ok(last);
    assert.equal(s.store.tasks.get(last.handle).status, 'new');
    assert.match(s.store.tasks.get(last.handle).notes, /Waits for|ran out of time/);
  });
});

describe('attemptRebases failures', () => {
  it('requeues the task that failed, finishes the others and rethrows the error', async () => {
    const s = setup([conflicting(1), conflicting(2)]);
    detailSteps(s.state, `${ION}!1`, [{}, {}, { sha: SHA_NEW }]);
    detailSteps(s.state, `${ION}!2`, [{}, {}, 'throw']);
    let applied;
    await assert.rejects(async () => {
      applied = (await runRebases(s)).applied;
    }, /GitLab 500/);
    assert.equal(applied, undefined);
    const tasks = s.store.tasks.listOpen('rebases');
    assert.equal(tasks.length, 1);
    const b = tasks[0];
    assert.ok(b);
    assert.equal(b.ref, `${ION}!2`);
    assert.equal(b.status, 'new');
    assert.match(b.notes, /rebase attempt stopped: .*GitLab 500.*tries again on the next cycle/);
    assert.deepEqual(s.state.rebasePuts, [`${ION}!1`, `${ION}!2`]);
  });

  it('requeues a task when the gate read itself fails', async () => {
    const s = setup([conflicting(5)]);
    detailSteps(s.state, REF5, ['throw']);
    await assert.rejects(runRebases(s), /GitLab 500/);
    const t = s.store.tasks.openFor('rebases', REF5);
    assert.equal(t?.status, 'new');
  });

  it('does not rebase the same head again after a retried task finishes', async () => {
    const s = setup([conflicting(5)]);
    detailSteps(s.state, REF5, ['throw', {}, {}]);
    await assert.rejects(runRebases(s), /GitLab 500/);
    assert.equal(s.store.tasks.openFor('rebases', REF5)?.status, 'new');
    const second = await runRebases(s);
    assert.equal(second.applied.recorded.length, 1);
    assert.deepEqual(s.state.rebasePuts, [REF5]);
    const parent = s.store.tasks.get(second.applied.recorded[0]?.task.handle ?? '');
    const child = s.store.tasks.children(parent.handle)[0];
    assert.ok(child);
    s.store.tasks.close(child.handle, 'done');
    assert.equal(s.store.tasks.listOpen('rebases').length, 0);
    const third = await runRebases(s);
    assert.equal(third.applied.recorded.length, 0);
    assert.equal(third.applied.unchanged, 1);
    assert.deepEqual(s.state.rebasePuts, [REF5]);
    assert.equal(s.store.tasks.listOpen('rebases').length, 0);
  });

  it('requeues started tasks and rethrows when the cycle is aborted during polling', async () => {
    const controller = new AbortController();
    const s = setup([conflicting(5)], 'live', controller.signal);
    detailSteps(s.state, REF5, [{}, {}, inProgress]);
    const sleeper = instantSleep(() => controller.abort());
    await assert.rejects(runRebases(s, sleeper.sleep), (err: unknown) => err instanceof Error);
    const t = s.store.tasks.openFor('rebases', REF5);
    assert.equal(t?.status, 'new');
    assert.match(t?.notes ?? '', /interrupted; it tries again on the next cycle/);
  });

  it('retries a task requeued by an abort on the next cycle and then leaves that head alone', async () => {
    const controller = new AbortController();
    const s = setup([conflicting(5)], 'live', controller.signal);
    detailSteps(s.state, REF5, [{}, {}, {}, {}, { sha: SHA_NEW }]);
    const sleeper = instantSleep(() => controller.abort());
    await assert.rejects(runRebases(s, sleeper.sleep));
    assert.equal(s.store.tasks.openFor('rebases', REF5)?.status, 'new');
    const next = rebasesCtx({ fake: s.fake, store: s.store });
    const second = await runRebases(next);
    assert.equal(second.applied.recorded.length, 1);
    assert.equal(s.store.tasks.listOpen('rebases').length, 0);
    assert.deepEqual(s.state.rebasePuts, [REF5, REF5]);
    const third = await runRebases(next);
    assert.equal(third.applied.recorded.length, 0);
    assert.deepEqual(s.state.rebasePuts, [REF5, REF5]);
  });

  it('starts nothing when the cycle was already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const s = setup([conflicting(5)], 'live', controller.signal);
    await assert.rejects(runRebases(s));
    assert.deepEqual(s.state.rebasePuts, []);
  });
});
