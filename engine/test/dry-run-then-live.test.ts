import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { JobKey, JobMode } from '../src/api/contract.js';
import { mrCommentsPrecheck } from '../src/jobs/mr-comments/precheck.js';
import { pipelinesPrecheck } from '../src/jobs/pipelines/precheck.js';
import { createRebasesPrecheck } from '../src/jobs/rebases/precheck.js';
import { resultItemKey } from '../src/jobs/reviews/markers.js';
import { reviewsPrecheck } from '../src/jobs/reviews/precheck.js';
import { applyFindings } from '../src/scheduler/findings.js';
import type { Precheck, PrecheckContext } from '../src/scheduler/types.js';
import type { Store } from '../src/store/index.js';
import { ANA, commentsCtx, commentsGitLab, note, thread } from './support/mr-comments.js';
import { SHA_A, pipelineGitLab, pipelinesCtx } from './support/pipelines.js';
import { conflicting, instantSleep, rebasesCtx, rebasesGitLab } from './support/rebases.js';
import { ION, reviewGitLab, reviewsCtx } from './support/reviews.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

const REF = `${ION}!5`;

function inMode(ctx: PrecheckContext, mode: JobMode): PrecheckContext {
  return { ...ctx, job: { ...ctx.job, settings: { ...ctx.job.settings, mode } } };
}

interface Rig {
  ctx: PrecheckContext;
  store: Store;
  precheck: Precheck;
  job: JobKey;
}

async function cycle(rig: Rig, mode: JobMode, finish = true) {
  const ctx = inMode(rig.ctx, mode);
  const result = await rig.precheck(ctx);
  const applied = applyFindings(rig.store, ctx.job, ctx.repos, result.findings);
  await result.after?.(applied.recorded, ctx);
  if (finish) {
    for (const r of applied.recorded) {
      for (const child of rig.store.tasks.children(r.task.handle)) {
        if (child.closed_at === null) rig.store.tasks.close(child.handle, 'done-auto', { note: 'finished' });
      }
      const t = rig.store.tasks.find(r.task.handle);
      if (t !== undefined && t.closed_at === null) rig.store.tasks.close(t.handle, 'done-auto', { note: 'finished' });
    }
  }
  return applied;
}

const rigs: Record<string, () => Rig> = {
  reviews: () => {
    const { fake } = reviewGitLab({ mrs: [{ iid: 5, sha: SHA_A, title: 'Add audit log' }] });
    const c = reviewsCtx({ fake });
    return { ...c, precheck: reviewsPrecheck, job: 'reviews' };
  },
  'mr-comments': () => {
    const g = commentsGitLab([{ iid: 5, discussions: [thread('aa', [note(101, ANA, 'Please fix this.')])] }]);
    const c = commentsCtx({ fake: g.fake });
    return { ...c, precheck: mrCommentsPrecheck, job: 'mr-comments' };
  },
  pipelines: () => {
    const g = pipelineGitLab({
      mrs: [{ iid: 5, sha: SHA_A, title: 'Add audit log' }],
      pipelines: { [REF]: [{ id: 100, sha: SHA_A, status: 'failed' }] },
      jobs: { 100: [{ id: 88, name: 'unit', status: 'failed', failure_reason: 'script_failure' }] },
    });
    const c = pipelinesCtx({ fake: g.fake });
    return { ...c, precheck: pipelinesPrecheck, job: 'pipelines' };
  },
  rebases: () => {
    const g = rebasesGitLab([conflicting(5)]);
    const c = rebasesCtx({ fake: g.fake, mode: 'dry-run' });
    return { ...c, precheck: createRebasesPrecheck({ sleep: instantSleep().sleep }), job: 'rebases' };
  },
};

for (const [name, make] of Object.entries(rigs)) {
  describe(`${name}: a dry run never blocks the live run`, () => {
    it('creates one live task for the same head after a dry-run cycle', async () => {
      const rig = make();
      const dry = await cycle(rig, 'dry-run');
      assert.equal(dry.recorded.filter((r) => r.created).length, 1);
      const live = await cycle(rig, 'live');
      assert.equal(live.recorded.filter((r) => r.created).length, 1);
      const again = await cycle(rig, 'live');
      assert.equal(again.recorded.length, 0);
      assert.equal(rig.store.tasks.listOpen().filter((t) => t.job === rig.job).length, 0);
    });

    it('skips a second dry-run cycle on the same head', async () => {
      const rig = make();
      assert.equal((await cycle(rig, 'dry-run')).recorded.length, 1);
      const second = await cycle(rig, 'dry-run');
      assert.equal(second.recorded.length, 0);
    });

    it('runs once after a stored marker without a mode when the job goes live', async () => {
      const rig = make();
      const first = await cycle(rig, 'dry-run');
      const marker = `seen:${REF}`;
      const stored = rig.store.handled.get(rig.job, marker)?.value;
      assert.ok(stored !== undefined && stored !== null && !stored.startsWith('live '));
      const live = await cycle(rig, 'live');
      assert.equal(live.recorded.length, 1);
      assert.ok(first.recorded.length === 1);
      assert.match(rig.store.handled.get(rig.job, marker)?.value ?? '', /^live /);
      assert.equal((await cycle(rig, 'live')).recorded.length, 0);
    });

    it('does not repeat a dry-run cycle after a live one on the same head', async () => {
      const rig = make();
      assert.equal((await cycle(rig, 'live')).recorded.length, 1);
      assert.equal((await cycle(rig, 'dry-run')).recorded.length, 0);
    });
  });
}

describe('reviews: a dry-run approval item at the same head', () => {
  function withItem(mode: 'dry-run' | 'live') {
    const rig = rigs['reviews']!();
    const item = rig.store.tasks.create({
      job: 'reviews',
      ref: REF,
      name: 'Ready for your approval: ion!5',
      created_by: 'job',
      status: 'needs feedback',
    });
    rig.store.handled.mark('reviews', resultItemKey(REF), `${item.handle} ${SHA_A}${mode === 'live' ? ' live' : ''}`);
    return { rig, item };
  }

  it('is cancelled and the live review goes ahead', async () => {
    const { rig, item } = withItem('dry-run');
    const live = await cycle(rig, 'live', false);
    assert.equal(rig.store.tasks.get(item.handle).status, 'cancelled');
    assert.match(
      rig.store.tasks.get(item.handle).notes,
      /Friday is now posting reviews live, so it is reviewing this commit again for real\./,
    );
    assert.equal(live.recorded.filter((r) => r.created).length, 1);
    assert.equal(rig.store.tasks.openFor('reviews', REF)?.status, 'new');
  });

  it('keeps blocking another dry run', async () => {
    const { rig, item } = withItem('dry-run');
    assert.equal((await cycle(rig, 'dry-run', false)).recorded.length, 0);
    assert.equal(rig.store.tasks.get(item.handle).status, 'needs feedback');
  });

  it('is a live item that still blocks a live review', async () => {
    const { rig, item } = withItem('live');
    assert.equal((await cycle(rig, 'live', false)).recorded.length, 0);
    assert.equal(rig.store.tasks.get(item.handle).status, 'needs feedback');
  });
});
