import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { UNSETTLED_LIMIT_MS, createRebasesPrecheck } from '../src/jobs/rebases/precheck.js';
import { jobDefinition } from '../src/jobs/registry.js';
import { promptValues } from '../src/runs/prompt.js';
import {
  ION,
  ROOST,
  SHA_NEW,
  SHA_OLD,
  conflicting,
  detailSteps,
  instantSleep,
  mr,
  rebasesCtx,
  rebasesGitLab,
} from './support/rebases.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

async function scan(mrs: Parameters<typeof rebasesGitLab>[0], prepare?: (c: ReturnType<typeof rebasesCtx>) => void) {
  const g = rebasesGitLab(mrs);
  const c = rebasesCtx({ fake: g.fake });
  prepare?.(c);
  const result = await createRebasesPrecheck({ sleep: instantSleep().sleep })(c.ctx);
  return { ...g, ...c, result };
}

function openTask(
  c: ReturnType<typeof rebasesCtx>,
  ref: string,
  status: 'new' | 'in progress' | 'needs feedback',
  withChild = false,
) {
  const t = c.store.tasks.create({ job: 'rebases', ref, subject: 'x', created_by: 'job' });
  if (status !== 'new') c.store.tasks.markInProgress(t.handle);
  if (status === 'needs feedback') c.store.tasks.escalate(t.handle, 'stuck');
  if (withChild) {
    c.store.tasks.create({ job: 'rebases', ref, subject: 'child', parent: t.handle, created_by: 'job' });
  }
  return t;
}

describe('rebasesPrecheck picks only conflicting merge requests', () => {
  it('reports a conflict with the four registry values and the head sha as the seen value', async () => {
    const r = await scan([
      conflicting(5, { title: 'Add audit', sha: SHA_OLD, source_branch: 'feat', target_branch: 'main' }),
    ]);
    assert.equal(r.result.findings.length, 1);
    const f = r.result.findings[0];
    assert.ok(f);
    assert.equal(f.ref, `${ION}!5`);
    assert.equal(f.subject, 'Add audit');
    assert.deepEqual(Object.keys(f.values).sort(), ['last_seen_sha', 'mr_url', 'source_branch', 'target_branch']);
    assert.deepEqual(
      Object.keys(f.values).sort(),
      jobDefinition('rebases')
        .placeholders.map((p) => p.name)
        .sort(),
    );
    assert.equal(f.values['last_seen_sha'], SHA_OLD);
    assert.equal(f.values['source_branch'], 'feat');
    assert.equal(f.values['target_branch'], 'main');
    assert.deepEqual(f.seen, { key: `${ION}!5`, value: SHA_OLD });
  });

  it('leaves a merge request that is only behind alone', async () => {
    const r = await scan([mr(5, { status: 'need_rebase' })]);
    assert.equal(r.result.findings.length, 0);
    assert.equal(r.fake.writes().length, 0);
  });

  it('picks a merge request GitLab reports as conflict by status alone', async () => {
    const r = await scan([mr(5, { has_conflicts: false, status: 'conflict' })]);
    assert.equal(r.result.findings.length, 1);
  });

  it('picks a draft with a conflict', async () => {
    const r = await scan([conflicting(5, { draft: true })]);
    assert.equal(r.result.findings.length, 1);
  });

  it('picks an approved merge request with a conflict and reads no approvals', async () => {
    const r = await scan([conflicting(5, { status: 'conflict' })]);
    assert.equal(r.result.findings.length, 1);
    assert.ok(r.fake.calls.every((call) => !/approv/.test(call.path)));
  });

  it('scans each configured repo and skips a clean one', async () => {
    const r = await scan([conflicting(5, { project: ION }), conflicting(6, { project: ROOST }), mr(7)]);
    assert.deepEqual(
      r.result.findings.map((f) => f.ref),
      [`${ION}!5`, `${ROOST}!6`],
    );
  });

  it('orders a stacked merge request after its parent', async () => {
    const r = await scan([
      conflicting(2, { source_branch: 'feat-b', target_branch: 'feat-a' }),
      conflicting(1, { source_branch: 'feat-a' }),
    ]);
    assert.deepEqual(
      r.result.findings.map((f) => f.ref),
      [`${ION}!1`, `${ION}!2`],
    );
  });
});

describe('rebasesPrecheck and a merge status GitLab has not settled', () => {
  for (const status of ['checking', 'unchecked', 'preparing', 'approvals_syncing']) {
    it(`skips a conflict flag while the detailed status is ${status}`, async () => {
      const r = await scan([mr(5, { has_conflicts: true, status })]);
      assert.equal(r.result.findings.length, 0);
    });
  }

  for (const merge_status of ['checking', 'unchecked', 'cannot_be_merged_recheck']) {
    it(`skips a conflict flag while merge_status is ${merge_status}`, async () => {
      const r = await scan([mr(5, { has_conflicts: true, status: 'conflict', merge_status })]);
      assert.equal(r.result.findings.length, 0);
    });
  }

  it('reports the conflict on the next cycle once the status settles, and closes nothing meanwhile', async () => {
    const g = rebasesGitLab([mr(5, { has_conflicts: true, status: 'checking' })]);
    const c = rebasesCtx({ fake: g.fake });
    const t = openTask(c, `${ION}!5`, 'new');
    const first = await createRebasesPrecheck({ sleep: instantSleep().sleep })(c.ctx);
    assert.equal(first.findings.length, 0);
    assert.equal(c.store.tasks.get(t.handle).status, 'new');
    assert.equal(c.store.tasks.get(t.handle).closed_at, null);
    const mrState = g.state.mrs[0];
    assert.ok(mrState);
    mrState.status = 'conflict';
    const second = await createRebasesPrecheck({ sleep: instantSleep().sleep })(c.ctx);
    assert.equal(second.findings.length, 1);
    assert.equal(second.findings[0]?.ref, `${ION}!5`);
  });
});

describe('rebasesPrecheck re-fetches an unsettled merge request', () => {
  const detailGets = (r: { fake: { calls: { path: string }[] } }) =>
    r.fake.calls.filter((c) => /merge_requests\/5$/.test(c.path)).length;

  it('fetches it once and acts on a settled conflict the detail shows', async () => {
    const g = rebasesGitLab([mr(5, { has_conflicts: true, status: 'unchecked' })]);
    detailSteps(g.state, `${ION}!5`, [{ status: 'conflict' }]);
    const c = rebasesCtx({ fake: g.fake });
    const result = await createRebasesPrecheck({ sleep: instantSleep().sleep })(c.ctx);
    assert.equal(result.findings.length, 1);
    assert.equal(detailGets(g), 1);
  });

  it('fetches nothing for a settled merge request', async () => {
    const r = await scan([conflicting(5)]);
    assert.equal(detailGets(r), 0);
  });

  it('keeps waiting under an hour and raises one needs-feedback task after it', async () => {
    const g = rebasesGitLab([mr(5, { has_conflicts: true, status: 'checking' })]);
    const c = rebasesCtx({ fake: g.fake });
    const run = (ms: number) =>
      createRebasesPrecheck({ sleep: instantSleep().sleep })({
        ...c.ctx,
        now: new Date(c.ctx.now.getTime() + ms),
      });
    assert.equal((await run(0)).findings.length, 0);
    assert.equal((await run(UNSETTLED_LIMIT_MS - 1000)).findings.length, 0);
    assert.equal(c.store.tasks.openFor('rebases', `${ION}!5`), undefined);
    await run(UNSETTLED_LIMIT_MS);
    const t = c.store.tasks.openFor('rebases', `${ION}!5`);
    assert.equal(t?.status, 'needs feedback');
    assert.match(t?.notes ?? '', /without finishing its merge status check/);
    await run(UNSETTLED_LIMIT_MS + 60_000);
    assert.equal(c.store.tasks.listOpen('rebases').length, 1);
  });

  it('escalates a requeued new task that stays unsettled for an hour, once', async () => {
    const g = rebasesGitLab([mr(5, { has_conflicts: true, status: 'checking' })]);
    const c = rebasesCtx({ fake: g.fake });
    const t = openTask(c, `${ION}!5`, 'new');
    const run = (ms: number) =>
      createRebasesPrecheck({ sleep: instantSleep().sleep })({
        ...c.ctx,
        now: new Date(c.ctx.now.getTime() + ms),
      });
    await run(0);
    await run(UNSETTLED_LIMIT_MS - 1000);
    assert.equal(c.store.tasks.get(t.handle).status, 'new');
    await run(UNSETTLED_LIMIT_MS);
    const after = c.store.tasks.get(t.handle);
    assert.equal(after.status, 'needs feedback');
    assert.match(after.notes, /without finishing its merge status check/);
    await run(UNSETTLED_LIMIT_MS + 60_000);
    assert.equal(c.store.tasks.listOpen('rebases').length, 1);
    assert.equal(c.store.tasks.get(t.handle).notes.split('without finishing').length, 2);
  });

  it('leaves an in-progress task alone at the limit', async () => {
    const g = rebasesGitLab([mr(5, { has_conflicts: true, status: 'checking' })]);
    const c = rebasesCtx({ fake: g.fake });
    const run = (ms: number) =>
      createRebasesPrecheck({ sleep: instantSleep().sleep })({
        ...c.ctx,
        now: new Date(c.ctx.now.getTime() + ms),
      });
    await run(0);
    const t = openTask(c, `${ION}!5`, 'in progress', true);
    await run(UNSETTLED_LIMIT_MS + 1000);
    assert.equal(c.store.tasks.get(t.handle).status, 'in progress');
  });

  it('clears the unsettled markers of a merge request that is no longer open', async () => {
    const g = rebasesGitLab([mr(5, { has_conflicts: true, status: 'checking' })]);
    const c = rebasesCtx({ fake: g.fake });
    const run = (ms: number) =>
      createRebasesPrecheck({ sleep: instantSleep().sleep })({
        ...c.ctx,
        now: new Date(c.ctx.now.getTime() + ms),
      });
    await run(0);
    await run(UNSETTLED_LIMIT_MS);
    assert.equal(c.store.handled.withPrefix('unsettled:').length, 2);
    g.state.mrs.length = 0;
    await run(UNSETTLED_LIMIT_MS + 1000);
    assert.equal(c.store.handled.withPrefix('unsettled:').length, 0);
  });

  it('restarts the clock once the status settles', async () => {
    const g = rebasesGitLab([mr(5, { has_conflicts: true, status: 'checking' })]);
    const c = rebasesCtx({ fake: g.fake });
    const run = (ms: number) =>
      createRebasesPrecheck({ sleep: instantSleep().sleep })({
        ...c.ctx,
        now: new Date(c.ctx.now.getTime() + ms),
      });
    await run(0);
    const m = g.state.mrs[0];
    assert.ok(m);
    m.status = 'mergeable';
    m.has_conflicts = false;
    await run(1000);
    m.status = 'checking';
    m.has_conflicts = true;
    await run(UNSETTLED_LIMIT_MS + 2000);
    assert.equal(c.store.tasks.openFor('rebases', `${ION}!5`), undefined);
  });
});

describe('rebasesPrecheck and tasks already open', () => {
  it('skips a merge request whose conflict child is working and does not close it', async () => {
    const r = await scan([conflicting(5)], (c) => {
      const t = openTask(c, `${ION}!5`, 'in progress', true);
      assert.ok(t);
    });
    assert.equal(r.result.findings.length, 0);
    assert.equal(r.store.tasks.openFor('rebases', `${ION}!5`)?.status, 'in progress');
  });

  it('requeues an interrupted attempt and then reports it with a pending seen value', async () => {
    let handle = '';
    const r = await scan([conflicting(5)], (c) => {
      handle = openTask(c, `${ION}!5`, 'in progress').handle;
    });
    const task = r.store.tasks.get(handle);
    assert.equal(task.status, 'new');
    assert.match(task.notes, /earlier rebase attempt was interrupted/);
    assert.equal(r.result.findings.length, 1);
    assert.match(r.result.findings[0]?.seen.value ?? '', new RegExp(`^${SHA_OLD}\\|pending:`));
  });

  it('reports a still-new task again with a pending value so the attempt retries it', async () => {
    const r = await scan([conflicting(5)], (c) => {
      openTask(c, `${ION}!5`, 'new');
    });
    assert.match(r.result.findings[0]?.seen.value ?? '', /\|pending:/);
  });

  it('closes a new task whose merge request is no longer open', async () => {
    let handle = '';
    const r = await scan([], (c) => {
      handle = openTask(c, `${ION}!6`, 'new').handle;
    });
    const t = r.store.tasks.get(handle);
    assert.equal(t.status, 'done-auto');
    assert.match(t.notes, /no longer open/);
  });

  it('closes a new task whose merge request no longer conflicts', async () => {
    let handle = '';
    const r = await scan([mr(5, { status: 'mergeable' })], (c) => {
      handle = openTask(c, `${ION}!5`, 'new').handle;
    });
    const t = r.store.tasks.get(handle);
    assert.equal(t.status, 'done-auto');
    assert.match(t.notes, /no longer reports a conflict/);
  });

  it('leaves an escalated task untouched when the conflict is gone', async () => {
    let handle = '';
    const r = await scan([mr(5)], (c) => {
      handle = openTask(c, `${ION}!5`, 'needs feedback').handle;
    });
    assert.equal(r.store.tasks.get(handle).status, 'needs feedback');
  });

  it('keeps a new task of an unscanned project', async () => {
    let handle = '';
    const r = await scan([], (c) => {
      handle = openTask(c, 'other/project!9', 'new').handle;
    });
    assert.equal(r.store.tasks.get(handle).status, 'new');
  });

  it('closes nothing when GitLab fails part-way through the scan', async () => {
    const g = rebasesGitLab([conflicting(5)]);
    g.state.failList = ROOST;
    const c = rebasesCtx({ fake: g.fake });
    const t = openTask(c, `${ION}!6`, 'new');
    await assert.rejects(createRebasesPrecheck({ sleep: instantSleep().sleep })(c.ctx), /GitLab is down/);
    assert.equal(c.store.tasks.get(t.handle).status, 'new');
  });

  it('records the finding values on the task prompt', async () => {
    const g = rebasesGitLab([conflicting(5, { sha: SHA_NEW })]);
    const c = rebasesCtx({ fake: g.fake });
    const result = await createRebasesPrecheck({ sleep: instantSleep().sleep })(c.ctx);
    const { applyFindings } = await import('../src/scheduler/findings.js');
    const applied = applyFindings(c.store, c.job, c.ctx.repos, result.findings);
    const task = applied.recorded[0]?.task;
    assert.ok(task);
    assert.equal(promptValues(task)['last_seen_sha'], SHA_NEW);
  });
});
