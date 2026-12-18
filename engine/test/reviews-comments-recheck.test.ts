import assert from 'node:assert/strict';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { GENERATED_NOTE_LINE } from '../src/actions/generated-note.js';
import { discussionsFingerprint } from '../src/jobs/reviews/discussions.js';
import {
  commentWatchKey,
  commentWatchValue,
  commentsSeenKey,
  lastReviewedKey,
  readCommentWatch,
  resultItemKey,
} from '../src/jobs/reviews/markers.js';
import { COMMENTS_POST_REFUSAL, reviewsChecks } from '../src/jobs/reviews/checks.js';
import { reviewsPrecheck } from '../src/jobs/reviews/precheck.js';
import { findReviewerSkill } from '../src/jobs/reviews/reviewer-skill.js';
import { parseVerdict, reviewsRunHook } from '../src/jobs/reviews/run-hook.js';
import { createLogger } from '../src/log.js';
import type { HostRunRequest } from '../src/queue/types.js';
import { encodePromptValues } from '../src/runs/prompt.js';
import type { RunReport } from '../src/runs/launcher.js';
import { upgradeMarkersForLiveStart } from '../src/runs/live-markers.js';
import { applyFindings } from '../src/scheduler/findings.js';
import type { Store } from '../src/store/index.js';
import { ION, SHA_A, SHA_B, fakePluginInstall, loadReviewsJob, reviewGitLab, reviewsCtx } from './support/reviews.js';
import { restoreRoot, tempRoot } from './support/temp-root.js';
import { testStore } from './support/store.js';
import { DEFAULT_REF, HEAD_SHA, testGate } from './support/gate.js';
import type { Discussion } from '../src/gitlab/types.js';

afterEach(restoreRoot);

const REF = `${ION}!5`;
const WAITING_NOTES = "Verdict: waiting on other reviewers' comments\n- ana, src/a.ts:3, asks why";
const FP = (n: number): string =>
  discussionsFingerprint(
    Array.from({ length: n }, (_, i) => ({
      id: `d${i}`,
      individual_note: true,
      notes: [{ id: i + 1, body: 'x', system: false, updated_at: '2026-12-14T10:00:00Z' }],
    })) as unknown as Discussion[],
  );

function rig(init: { mode?: 'live' | 'dry-run'; notes?: number; sha?: string } = {}) {
  const { fake, state } = reviewGitLab({ mrs: [{ iid: 5, sha: init.sha ?? SHA_A, title: 'Add audit log' }] });
  state.notes[5] = Array.from({ length: init.notes ?? 1 }, (_, i) => ({ id: i + 1 }));
  const c = reviewsCtx({ fake });
  const mode = init.mode ?? 'live';
  const ctx = { ...c.ctx, job: loadReviewsJob(mode) };
  return { ...c, ctx, state, fake, mode };
}

function watch(
  store: Store,
  state: 'waiting' | 'ready',
  fp: string,
  mode: 'live' | 'dry-run' = 'live',
  head = SHA_A,
): void {
  store.handled.mark('reviews', commentWatchKey(REF), commentWatchValue(state, head, fp, mode));
}

describe('discussions fingerprint', () => {
  it('ignores system notes and Friday notes and tracks count and newest note', () => {
    const note = (id: number, extra: Record<string, unknown> = {}) => ({
      id: `d${id}`,
      individual_note: true,
      notes: [{ id, body: 'hi', system: false, updated_at: '2026-12-14T10:00:00Z', ...extra }],
    });
    const base = discussionsFingerprint([note(1)] as unknown as Discussion[]);
    const withNoise = discussionsFingerprint([
      note(1),
      note(2, { system: true }),
      note(3, { body: `${GENERATED_NOTE_LINE}\n\nSummary` }),
    ] as unknown as Discussion[]);
    assert.equal(withNoise, base);
    assert.notEqual(discussionsFingerprint([note(1), note(4)] as unknown as Discussion[]), base);
    assert.notEqual(
      discussionsFingerprint([note(1, { updated_at: '2026-12-15T10:00:00Z' })] as unknown as Discussion[]),
      base,
    );
    assert.equal(discussionsFingerprint([]), '0');
  });

  it('round-trips the watch marker with an empty fingerprint', () => {
    const { store } = testStore();
    watch(store, 'waiting', '', 'dry-run');
    assert.deepEqual(readCommentWatch(store, REF), {
      state: 'waiting',
      headSha: SHA_A,
      fingerprint: '',
      mode: 'dry-run',
    });
  });
});

describe('comments recheck in the precheck', () => {
  it('does nothing for a waiting merge request whose discussions did not change', async () => {
    const r = rig();
    r.store.handled.mark('reviews', lastReviewedKey(REF), SHA_A);
    watch(r.store, 'waiting', FP(1));
    assert.deepEqual((await reviewsPrecheck(r.ctx)).findings, []);
  });

  it('emits one comments-only finding on a new note and not again for the same discussions', async () => {
    const r = rig({ notes: 2 });
    r.store.handled.mark('reviews', lastReviewedKey(REF), SHA_A);
    watch(r.store, 'waiting', FP(1));
    const { findings } = await reviewsPrecheck(r.ctx);
    assert.equal(findings.length, 1);
    assert.equal(findings[0]?.values['review_scope'], 'comments');
    assert.equal(findings[0]?.seen.key, commentsSeenKey(REF));
    assert.equal(findings[0]?.seen.value, `${SHA_A}:comments:${FP(2)}`);
    const first = applyFindings(r.store, r.ctx.job, r.ctx.repos, findings);
    assert.equal(first.recorded.length, 1);
    r.store.tasks.close(first.recorded[0]!.task.handle, 'done-auto');
    const again = applyFindings(r.store, r.ctx.job, r.ctx.repos, (await reviewsPrecheck(r.ctx)).findings);
    assert.equal(again.recorded.length, 0);
    state(r).notes[5]?.push({ id: 3 });
    const third = applyFindings(r.store, r.ctx.job, r.ctx.repos, (await reviewsPrecheck(r.ctx)).findings);
    assert.equal(third.recorded.length, 1);
  });

  it('emits a comments-only finding and cancels the approval item when a note arrives', async () => {
    const r = rig({ notes: 2 });
    r.store.handled.mark('reviews', lastReviewedKey(REF), SHA_A);
    const item = r.store.tasks.create({
      job: 'reviews',
      ref: REF,
      name: 'Ready for your approval: ion!5',
      created_by: 'job',
      status: 'needs feedback',
    });
    r.store.handled.mark('reviews', resultItemKey(REF), `${item.handle} ${SHA_A} live`);
    watch(r.store, 'ready', FP(1));
    const { findings } = await reviewsPrecheck(r.ctx);
    assert.equal(findings.length, 1);
    assert.equal(findings[0]?.values['review_scope'], 'comments');
    assert.equal(r.store.tasks.get(item.handle).status, 'cancelled');
    assert.match(r.store.tasks.get(item.handle).notes, /New comments arrived/);
    const applied = applyFindings(r.store, r.ctx.job, r.ctx.repos, findings);
    assert.equal(applied.recorded[0]?.created, true);
    assert.equal(r.store.tasks.listOpen().filter((t) => t.ref === REF).length, 1);
  });

  it('leaves an approval item alone when the discussions did not change, and reads no discussions without a watch', async () => {
    const r = rig();
    r.store.handled.mark('reviews', lastReviewedKey(REF), SHA_A);
    const item = r.store.tasks.create({
      job: 'reviews',
      ref: REF,
      name: 'Ready for your approval: ion!5',
      created_by: 'job',
      status: 'needs feedback',
    });
    r.store.handled.mark('reviews', resultItemKey(REF), `${item.handle} ${SHA_A} live`);
    watch(r.store, 'ready', FP(1));
    assert.deepEqual((await reviewsPrecheck(r.ctx)).findings, []);
    assert.equal(r.store.tasks.get(item.handle).status, 'needs feedback');
    const plain = rig();
    plain.store.handled.mark('reviews', lastReviewedKey(REF), SHA_A);
    await reviewsPrecheck(plain.ctx);
    assert.ok(!plain.fake.calls.some((c) => c.path.endsWith('/discussions')));
  });

  it('ignores a ready watch with no open approval item', async () => {
    const r = rig({ notes: 3 });
    r.store.handled.mark('reviews', lastReviewedKey(REF), SHA_A);
    watch(r.store, 'ready', FP(1));
    assert.deepEqual((await reviewsPrecheck(r.ctx)).findings, []);
  });

  it('reviews a new head in full and clears nothing early', async () => {
    const r = rig({ notes: 3, sha: SHA_B });
    r.store.handled.mark('reviews', lastReviewedKey(REF), SHA_A);
    watch(r.store, 'waiting', FP(1));
    const { findings } = await reviewsPrecheck(r.ctx);
    assert.equal(findings.length, 1);
    assert.equal(findings[0]?.values['review_scope'], 'full');
    assert.equal(findings[0]?.values['head_sha'], SHA_B);
  });

  it('does not treat a dry-run waiting marker as live', async () => {
    const r = rig({ notes: 3 });
    watch(r.store, 'waiting', FP(1), 'dry-run');
    const { findings } = await reviewsPrecheck(r.ctx);
    assert.equal(findings.length, 1);
    assert.equal(findings[0]?.values['review_scope'], 'full');
  });

  it('rechecks comments in dry-run against a dry-run marker without repeating the full review', async () => {
    const r = rig({ mode: 'dry-run', notes: 2 });
    watch(r.store, 'waiting', FP(1), 'dry-run');
    const { findings } = await reviewsPrecheck(r.ctx);
    assert.equal(findings.length, 1);
    assert.equal(findings[0]?.values['review_scope'], 'comments');
    const applied = applyFindings(r.store, r.ctx.job, r.ctx.repos, findings);
    const task = applied.recorded[0]!.task;
    assert.match(r.store.handled.get('reviews', `seen:${commentsSeenKey(REF)}`)?.value ?? '', /^a{40}:comments:/);
    upgradeMarkersForLiveStart(r.store, loadReviewsJob('live'), task);
    assert.match(r.store.handled.get('reviews', `seen:${commentsSeenKey(REF)}`)?.value ?? '', /^live a{40}:comments:/);
  });
});

function state(r: ReturnType<typeof rig>) {
  return r.state;
}

const report = (finishNotes: string): RunReport => ({
  runId: 1,
  outcome: 'reported',
  detail: null,
  costUsd: null,
  sessionId: null,
  usageLimit: null,
  permissionDenials: [],
  finishNotes,
});

async function hookRig(init: { scope?: 'full' | 'comments'; mode?: 'live' | 'dry-run'; notes?: number } = {}) {
  const root = tempRoot();
  const home = path.join(root, 'home');
  await fakePluginInstall(home);
  const { store } = testStore();
  const { fake, state: gl } = reviewGitLab({ mrs: [{ iid: 5, sha: SHA_A }] });
  gl.notes[5] = Array.from({ length: init.notes ?? 1 }, (_, i) => ({ id: i + 1 }));
  const lines: Record<string, unknown>[] = [];
  const hook = reviewsRunHook({
    store,
    log: createLogger({
      name: 'test',
      level: 'debug',
      sink: (l) => lines.push(JSON.parse(l) as Record<string, unknown>),
    }),
    findSkill: () => findReviewerSkill({ home }),
    tools: () => Promise.resolve({ pathDirs: [] }),
    gitlab: reviewsCtx({ fake, store }).ctx.gitlab,
  });
  const task = store.tasks.create({
    job: 'reviews',
    ref: REF,
    subject: 'Add audit log',
    created_by: 'job',
    prompt: encodePromptValues({
      head_sha: SHA_A,
      mr_url: 'https://x/mr/5',
      ...(init.scope === undefined ? {} : { review_scope: init.scope }),
    }),
  });
  const mode = init.mode ?? 'live';
  const job = loadReviewsJob(mode);
  const req = (): HostRunRequest => ({
    task: store.tasks.get(task.handle),
    job,
    isRetry: false,
    signal: new AbortController().signal,
  });
  const run = async (notes: string): Promise<void> => {
    const prepared = await hook.prepare?.(req());
    await prepared?.dispose();
    store.tasks.markInProgress(task.handle);
    store.tasks.close(task.handle, 'done-auto', { note: notes });
    await hook.after?.(req(), report(notes));
  };
  return { store, task, run, req, hook, gl };
}

describe('comments recheck in the run hook', () => {
  it('parses the waiting verdict only on the first line', () => {
    assert.equal(parseVerdict(WAITING_NOTES), 'waiting');
    assert.equal(parseVerdict('Verdict: waiting on other reviewers comments'), null);
  });

  it('raises no item and records a waiting marker with the discussions fingerprint', async () => {
    const r = await hookRig();
    await r.run(WAITING_NOTES);
    assert.equal(r.store.tasks.listNeedsMe().length, 0);
    assert.deepEqual(readCommentWatch(r.store, REF), {
      state: 'waiting',
      headSha: SHA_A,
      fingerprint: FP(1),
      mode: 'live',
    });
    assert.equal(r.store.handled.get('reviews', lastReviewedKey(REF))?.value, SHA_A);
  });

  it('keeps the fingerprint from before the run when comments arrive during it', async () => {
    const r = await hookRig();
    const prepared = await r.hook.prepare?.(r.req());
    await prepared?.dispose();
    r.gl.notes[5]?.push({ id: 9 });
    r.store.tasks.markInProgress(r.task.handle);
    r.store.tasks.close(r.task.handle, 'done-auto', { note: WAITING_NOTES });
    await r.hook.after?.(r.req(), report(WAITING_NOTES));
    assert.equal(readCommentWatch(r.store, REF)?.fingerprint, FP(1));
  });

  it('raises the approval item with the fingerprint on ready', async () => {
    const r = await hookRig();
    await r.run('Verdict: ready for approval');
    assert.equal(r.store.tasks.listNeedsMe()[0]?.name, 'Ready for your approval: ion!5');
    assert.deepEqual(readCommentWatch(r.store, REF), {
      state: 'ready',
      headSha: SHA_A,
      fingerprint: FP(1),
      mode: 'live',
    });
  });

  it('clears the watch when changes are needed', async () => {
    const r = await hookRig();
    watch(r.store, 'waiting', FP(1));
    await r.run('Verdict: changes needed');
    assert.equal(readCommentWatch(r.store, REF), null);
    assert.equal(r.store.tasks.listNeedsMe().length, 0);
  });

  it('a comments-only waiting run cancels the open approval item and leaves last-reviewed alone', async () => {
    const other = await hookRig({ scope: 'comments' });
    other.store.handled.mark('reviews', lastReviewedKey(REF), 'old');
    other.store.tasks.markInProgress(other.task.handle);
    other.store.tasks.close(other.task.handle, 'done-auto', { note: WAITING_NOTES });
    const item2 = other.store.tasks.create({
      job: 'reviews',
      ref: REF,
      name: 'Ready for your approval: ion!5',
      created_by: 'job',
      status: 'needs feedback',
    });
    other.store.handled.mark('reviews', resultItemKey(REF), `${item2.handle} ${SHA_A} live`);
    await other.hook.after?.(other.req(), report(WAITING_NOTES));
    assert.equal(other.store.tasks.get(item2.handle).status, 'cancelled');
    assert.match(other.store.tasks.get(item2.handle).notes, /not addressed yet/);
    assert.equal(other.store.handled.get('reviews', lastReviewedKey(REF))?.value, 'old');
    assert.equal(readCommentWatch(other.store, REF)?.state, 'waiting');
  });

  it('a comments-only ready run raises the item without touching last-reviewed, and uses sonnet with $1', async () => {
    const r = await hookRig({ scope: 'comments' });
    const prepared = await r.hook.prepare?.(r.req());
    assert.equal(prepared?.extras.model, 'sonnet');
    assert.equal(prepared?.extras.budgetUsd, 1);
    await prepared?.dispose();
    r.store.tasks.markInProgress(r.task.handle);
    r.store.tasks.close(r.task.handle, 'done-auto', { note: 'Verdict: ready for approval' });
    await r.hook.after?.(r.req(), report('Verdict: ready for approval'));
    assert.equal(r.store.tasks.listNeedsMe().length, 1);
    assert.equal(r.store.handled.get('reviews', lastReviewedKey(REF)), undefined);
    assert.equal(readCommentWatch(r.store, REF)?.state, 'ready');
  });

  it('keeps the job model and budget for a full review and fills in the scope for an old task', async () => {
    const r = await hookRig();
    const prepared = await r.hook.prepare?.(r.req());
    assert.equal(prepared?.extras.model, undefined);
    assert.equal(prepared?.extras.budgetUsd, undefined);
    assert.equal(prepared?.extras.promptValues?.['review_scope'], 'full');
    await prepared?.dispose();
  });

  it('a comments-only run that says changes needed raises a check item', async () => {
    const r = await hookRig({ scope: 'comments' });
    await r.run('Verdict: changes needed');
    assert.equal(r.store.tasks.listNeedsMe()[0]?.name, 'Check the review of ion!5');
  });

  it('records a dry-run marker in dry-run', async () => {
    const r = await hookRig({ mode: 'dry-run' });
    await r.run(WAITING_NOTES);
    assert.equal(readCommentWatch(r.store, REF)?.mode, 'dry-run');
    assert.equal(r.store.handled.get('reviews', lastReviewedKey(REF)), undefined);
  });
});

describe('comments recheck guards', () => {
  it('refuses both posts of a comments-scope task and records the refusal', async () => {
    const h = testGate({ checks: { reviews: reviewsChecks } });
    const t = h.task('reviews', DEFAULT_REF, { prompt: encodePromptValues({ review_scope: 'comments' }) });
    for (const request of [
      { action: 'post_mr_comment', ref: DEFAULT_REF, body: 'summary' },
      { action: 'post_review_note', ref: DEFAULT_REF, head_sha: HEAD_SHA, file: 'a.ts', new_line: 1, body: 'x' },
    ] as const) {
      const out = await h.gate.request({ task: t.handle, runId: t.runId, origin: 'agent' }, request);
      assert.equal(out.result, 'refused');
      assert.equal(out.reason, COMMENTS_POST_REFUSAL);
    }
    assert.equal(h.fake.writes().length, 0);
    assert.deepEqual(
      h.store.actions.forTask(t.handle).map((a) => `${a.action}:${a.result}`),
      ['post_mr_comment:refused', 'post_review_note:refused'],
    );
  });

  it('lets a full-scope task post', async () => {
    const h = testGate({ checks: { reviews: reviewsChecks } });
    const t = h.task('reviews', DEFAULT_REF, { prompt: encodePromptValues({ review_scope: 'full' }) });
    const out = await h.gate.request(
      { task: t.handle, runId: t.runId, origin: 'agent' },
      { action: 'post_mr_comment', ref: DEFAULT_REF, body: 'summary' },
    );
    assert.equal(out.result, 'done');
  });

  it('lists only the review_diff.py line for a comments run and all lines for a full run', async () => {
    const comments = await hookRig({ scope: 'comments' });
    const c = await comments.hook.prepare?.(comments.req());
    const commentLines = (c?.extras.promptValues?.['review_commands'] ?? '').split('\n').map((l) => l.trim());
    assert.equal(commentLines.length, 1);
    assert.match(commentLines[0] ?? '', /review_diff\.py/);
    await c?.dispose();
    const full = await hookRig();
    const f = await full.hook.prepare?.(full.req());
    assert.equal((f?.extras.promptValues?.['review_commands'] ?? '').split('\n').length, 4);
    await f?.dispose();
  });

  it('passes the real last-reviewed commit to a comments finding', async () => {
    const r = rig({ notes: 2 });
    r.store.handled.mark('reviews', lastReviewedKey(REF), SHA_A);
    watch(r.store, 'waiting', FP(1));
    const { findings } = await reviewsPrecheck(r.ctx);
    assert.equal(findings[0]?.values['last_reviewed_sha'], 'none');
    const r2 = rig({ notes: 2 });
    r2.state.mergeBases[SHA_A] = SHA_A;
    r2.store.handled.mark('reviews', lastReviewedKey(REF), SHA_A);
    watch(r2.store, 'waiting', FP(1));
    assert.equal((await reviewsPrecheck(r2.ctx)).findings[0]?.values['last_reviewed_sha'], SHA_A);
  });

  it('keeps the approval item when the recheck of these comments was already created', async () => {
    const r = rig({ notes: 2 });
    r.store.handled.mark('reviews', lastReviewedKey(REF), SHA_A);
    const item = r.store.tasks.create({
      job: 'reviews',
      ref: REF,
      name: 'Ready for your approval: ion!5',
      created_by: 'job',
      status: 'needs feedback',
    });
    r.store.handled.mark('reviews', resultItemKey(REF), `${item.handle} ${SHA_A} live`);
    watch(r.store, 'ready', FP(1));
    r.store.handled.mark('reviews', `seen:${commentsSeenKey(REF)}`, `live ${SHA_A}:comments:${FP(2)}`);
    assert.deepEqual((await reviewsPrecheck(r.ctx)).findings, []);
    assert.equal(r.store.tasks.get(item.handle).status, 'needs feedback');
    assert.equal(readCommentWatch(r.store, REF)?.fingerprint, FP(2));
  });

  it('watches from the new comments after a failed recheck was closed, and does not fetch while it is open', async () => {
    const r = rig({ notes: 2 });
    r.store.handled.mark('reviews', lastReviewedKey(REF), SHA_A);
    watch(r.store, 'waiting', FP(1));
    const first = applyFindings(r.store, r.ctx.job, r.ctx.repos, (await reviewsPrecheck(r.ctx)).findings);
    const handle = first.recorded[0]!.task.handle;
    r.store.tasks.markInProgress(handle);
    r.store.tasks.escalate(handle, 'The run failed');
    const calls = (): number => r.fake.calls.filter((c) => c.path.endsWith('/discussions')).length;
    const before = calls();
    assert.deepEqual((await reviewsPrecheck(r.ctx)).findings, []);
    assert.equal(calls(), before);
    r.store.tasks.close(handle, 'done-auto');
    assert.deepEqual((await reviewsPrecheck(r.ctx)).findings, []);
    assert.equal(readCommentWatch(r.store, REF)?.fingerprint, FP(2));
    const after = calls();
    assert.deepEqual((await reviewsPrecheck(r.ctx)).findings, []);
    assert.equal(calls(), after + 1);
    r.state.notes[5]?.push({ id: 3 });
    assert.equal((await reviewsPrecheck(r.ctx)).findings.length, 1);
  });
});
