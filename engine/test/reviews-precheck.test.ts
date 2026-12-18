import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { jobDefinition } from '../src/jobs/registry.js';
import { reviewsPrecheck } from '../src/jobs/reviews/precheck.js';
import { lastReviewedKey, resultItemKey } from '../src/jobs/reviews/markers.js';
import { applyFindings } from '../src/scheduler/findings.js';
import { DEFAULT_ENGINE_SETTINGS } from '../src/settings/engine-settings.js';
import { BASE, ION, ROOST, SHA_A, SHA_B, TESTS_REPO, reviewGitLab, reviewsCtx } from './support/reviews.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

const REF = `${ION}!5`;

describe('reviewsPrecheck', () => {
  it('finds a merge request where Mike is a reviewer', async () => {
    const { fake } = reviewGitLab({ mrs: [{ iid: 5, sha: SHA_A, title: 'Add audit log' }] });
    const { ctx } = reviewsCtx({ fake });
    const { findings } = await reviewsPrecheck(ctx);
    assert.equal(findings.length, 1);
    const f = findings[0];
    assert.equal(f?.ref, REF);
    assert.deepEqual(f?.values, {
      mr_url: `https://gitlab.example.invalid/${ION}/-/merge_requests/5`,
      head_sha: SHA_A,
      last_reviewed_sha: 'none',
      base_sha: BASE,
      target_branch: 'master',
      review_scope: 'full',
    });
    assert.deepEqual(f?.seen, { key: REF, value: SHA_A });
    const own = new Set(jobDefinition('reviews').placeholders.map((p) => p.name));
    for (const key of Object.keys(f?.values ?? {})) assert.ok(own.has(key), key);
    assert.ok(!('review_commands' in (f?.values ?? {})));
  });

  it('skips drafts, own merge requests outside test repos and merge requests Mike does not review', async () => {
    const { fake } = reviewGitLab({
      mrs: [
        { iid: 1, sha: SHA_A, draft: true },
        { iid: 2, sha: SHA_A, author: 7 },
        { iid: 3, sha: SHA_A, reviewers: [9] },
      ],
    });
    const { ctx } = reviewsCtx({ fake });
    assert.deepEqual((await reviewsPrecheck(ctx)).findings, []);
  });

  it('counts his own merge request in a test-only repo', async () => {
    const { fake } = reviewGitLab({ mrs: [{ project: TESTS_REPO, iid: 4, sha: SHA_A, author: 7 }] });
    const { ctx } = reviewsCtx({ fake });
    assert.equal((await reviewsPrecheck(ctx)).findings.length, 1);
  });

  it('skips a head that was already reviewed and passes the base for the next one', async () => {
    const { fake, state } = reviewGitLab({ mrs: [{ iid: 5, sha: SHA_B }], mergeBases: { [SHA_A]: SHA_A } });
    const { ctx, store } = reviewsCtx({ fake });
    store.handled.mark('reviews', lastReviewedKey(REF), SHA_B);
    assert.deepEqual((await reviewsPrecheck(ctx)).findings, []);
    store.handled.mark('reviews', lastReviewedKey(REF), SHA_A);
    const { findings } = await reviewsPrecheck(ctx);
    assert.equal(findings[0]?.values['last_reviewed_sha'], SHA_A);
    assert.match(findings[0]?.facts ?? '', /commits since aaaaaaaa/);
    state.mergeBases[SHA_A] = SHA_B.replace(/b/g, 'd');
    assert.equal((await reviewsPrecheck(ctx)).findings[0]?.values['last_reviewed_sha'], 'none');
    state.mergeBases[SHA_A] = 404;
    assert.equal((await reviewsPrecheck(ctx)).findings[0]?.values['last_reviewed_sha'], 'none');
  });

  it('leaves a merge request alone while a run reviews it', async () => {
    const { fake } = reviewGitLab({ mrs: [{ iid: 5, sha: SHA_A }] });
    const { ctx, store } = reviewsCtx({ fake });
    const t = store.tasks.create({ job: 'reviews', ref: REF, subject: 'x', created_by: 'job' });
    store.tasks.markInProgress(t.handle);
    assert.deepEqual((await reviewsPrecheck(ctx)).findings, []);
  });

  it('waits for GitLab to compute the diff', async () => {
    const { fake } = reviewGitLab({ mrs: [{ iid: 5, sha: SHA_A, noDiffRefs: true }] });
    const { ctx, lines } = reviewsCtx({ fake });
    assert.deepEqual((await reviewsPrecheck(ctx)).findings, []);
    assert.equal(lines.filter((l) => l['level'] === 'info').length, 1);
  });

  it('keeps an approval item for the same head and cancels it for a new head', async () => {
    const { fake, state } = reviewGitLab({ mrs: [{ iid: 5, sha: SHA_A }] });
    const { ctx, store } = reviewsCtx({ fake });
    const item = store.tasks.create({
      job: 'reviews',
      ref: REF,
      name: 'Ready for your approval: ion!5',
      created_by: 'job',
      status: 'needs feedback',
    });
    store.handled.mark('reviews', resultItemKey(REF), `${item.handle} ${SHA_A}`);
    assert.deepEqual((await reviewsPrecheck(ctx)).findings, []);
    assert.equal(store.tasks.get(item.handle).status, 'needs feedback');
    state.mrs[0] = { iid: 5, sha: SHA_B };
    const { findings } = await reviewsPrecheck(ctx);
    assert.equal(store.tasks.get(item.handle).status, 'cancelled');
    assert.match(store.tasks.get(item.handle).notes, /New commits landed/);
    assert.equal(findings.length, 1);
    const job = ctx.job;
    const applied = applyFindings(store, job, ctx.repos, findings);
    assert.equal(applied.recorded[0]?.created, true);
    assert.equal(store.tasks.openFor('reviews', REF)?.status, 'new');
  });

  it('closes tasks of merge requests that are gone and leaves other items alone', async () => {
    const { fake } = reviewGitLab({ mrs: [] });
    const { ctx, store } = reviewsCtx({ fake });
    const gone = store.tasks.create({ job: 'reviews', ref: `${ION}!6`, subject: 'x', created_by: 'job' });
    const asking = store.tasks.create({
      job: 'reviews',
      ref: `${ION}!7`,
      subject: 'y',
      created_by: 'job',
      status: 'needs feedback',
    });
    const fileItem = store.tasks.create({
      job: 'reviews',
      ref: 'jobs/reviews/job.md',
      subject: 'z',
      created_by: 'job',
      status: 'needs feedback',
    });
    await reviewsPrecheck(ctx);
    assert.equal(store.tasks.get(gone.handle).status, 'done-auto');
    assert.equal(store.tasks.get(asking.handle).status, 'needs feedback');
    assert.equal(store.tasks.get(fileItem.handle).status, 'needs feedback');
  });

  it('changes nothing when a later repo fails', async () => {
    const { fake } = reviewGitLab({ mrs: [], failProject: ROOST });
    const { ctx, store } = reviewsCtx({ fake });
    const t = store.tasks.create({ job: 'reviews', ref: `${ION}!6`, subject: 'x', created_by: 'job' });
    await assert.rejects(reviewsPrecheck(ctx));
    assert.equal(store.tasks.get(t.handle).status, 'new');
  });

  it('stops when aborted before any GitLab call', async () => {
    const { fake } = reviewGitLab({ mrs: [{ iid: 5, sha: SHA_A }] });
    const ac = new AbortController();
    ac.abort();
    const { ctx } = reviewsCtx({ fake, signal: ac.signal, repos: DEFAULT_ENGINE_SETTINGS.repos });
    await assert.rejects(reviewsPrecheck(ctx));
    assert.equal(fake.calls.length, 0);
  });
});

describe('reviewsPrecheck closing and re-applying', () => {
  it('closes an approval item whose merge request is no longer listed', async () => {
    const { fake } = reviewGitLab({ mrs: [] });
    const { ctx, store } = reviewsCtx({ fake });
    const item = store.tasks.create({
      job: 'reviews',
      ref: `${ION}!6`,
      name: 'Ready for your approval: ion!6',
      created_by: 'job',
      status: 'needs feedback',
    });
    store.handled.mark('reviews', resultItemKey(`${ION}!6`), `${item.handle} ${SHA_A}`);
    await reviewsPrecheck(ctx);
    assert.equal(store.tasks.get(item.handle).status, 'done-auto');
    assert.match(store.tasks.get(item.handle).notes, /no longer finds/);
  });

  it('leaves a task of a project that was not scanned alone', async () => {
    const { fake } = reviewGitLab({ mrs: [] });
    const { ctx, store } = reviewsCtx({ fake, repos: DEFAULT_ENGINE_SETTINGS.repos.filter((r) => r.project === ION) });
    const other = store.tasks.create({ job: 'reviews', ref: `${ROOST}!2`, subject: 'x', created_by: 'job' });
    await reviewsPrecheck(ctx);
    assert.equal(store.tasks.get(other.handle).status, 'new');
  });

  it('records one task for the same head twice', async () => {
    const { fake } = reviewGitLab({ mrs: [{ iid: 5, sha: SHA_A, title: 'Add audit log' }] });
    const { ctx, store } = reviewsCtx({ fake });
    const first = applyFindings(store, ctx.job, ctx.repos, (await reviewsPrecheck(ctx)).findings);
    assert.equal(first.recorded[0]?.created, true);
    const second = applyFindings(store, ctx.job, ctx.repos, (await reviewsPrecheck(ctx)).findings);
    assert.equal(second.recorded.length, 0);
    assert.equal(store.tasks.listOpen().filter((t) => t.job === 'reviews').length, 1);
    assert.match(store.tasks.openFor('reviews', REF)?.name ?? '', /^Review ion!5, Add audit log/);
  });

  it('updates a task that has not started when a new head is pushed', async () => {
    const { fake, state } = reviewGitLab({ mrs: [{ iid: 5, sha: SHA_A }] });
    const { ctx, store } = reviewsCtx({ fake });
    applyFindings(store, ctx.job, ctx.repos, (await reviewsPrecheck(ctx)).findings);
    const before = store.tasks.openFor('reviews', REF);
    state.mrs[0] = { iid: 5, sha: SHA_B };
    applyFindings(store, ctx.job, ctx.repos, (await reviewsPrecheck(ctx)).findings);
    const after = store.tasks.openFor('reviews', REF);
    assert.equal(after?.handle, before?.handle);
    assert.match(after?.prompt ?? '', new RegExp(`"head_sha":"${SHA_B}"`));
  });
});
