import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { GENERATED_NOTE_LINE } from '../src/actions/generated-note.js';
import { DEFAULT_REF, HEAD_SHA, testGate } from './support/gate.js';
import { restoreRoot } from './support/temp-root.js';

type Harness = ReturnType<typeof testGate>;
type Task = { handle: string; runId: number };

function ask(h: Harness, t: Task, raw: Record<string, unknown>, runMode?: 'live' | 'dry-run') {
  return h.gate.request(
    { task: t.handle, runId: t.runId, origin: 'agent', ...(runMode ? { runMode } : {}) },
    { ref: DEFAULT_REF, ...raw },
  );
}

const ALL_DRY = {
  reviews: 'dry-run',
  'mr-comments': 'dry-run',
  pipelines: 'dry-run',
  rebases: 'dry-run',
  'ad-hoc': 'dry-run',
} as const;

describe('dry-run', () => {
  afterEach(() => restoreRoot());

  it('writes nothing for any of the seven actions and records would rows', async () => {
    const h = testGate({ modes: ALL_DRY });
    const reviews = h.task('reviews');
    const comments = h.task('mr-comments');
    const pipelines = h.task('pipelines');
    const rebases = h.task('rebases');
    const adhoc = h.task('ad-hoc');
    const requests: [Task, Record<string, unknown>][] = [
      [reviews, { action: 'post_review_note', head_sha: HEAD_SHA, file: 'a.ts', new_line: 1, body: 'x' }],
      [reviews, { action: 'post_mr_comment', body: 'x' }],
      [comments, { action: 'reply_to_thread', thread: 'd1', body: 'x' }],
      [comments, { action: 'resolve_thread', thread: 'd1' }],
      [comments, { action: 'award_emoji', note: 11, name: 'tada' }],
      [pipelines, { action: 'retry_job', job: 88 }],
      [rebases, { action: 'rebase_mr' }],
    ];
    const results: string[] = [];
    for (const [t, raw] of requests) results.push((await ask(h, t, raw)).result);
    assert.deepEqual(results, Array(7).fill('would'));
    assert.equal(h.fake.writes().length, 0);
    const rows = [reviews, comments, pipelines, rebases].flatMap((t) => h.store.actions.forTask(t.handle));
    assert.equal(rows.length, 7);
    assert.ok(rows.every((r) => r.result === 'would'));
    assert.equal(h.store.actions.forTask(adhoc.handle).length, 0);
  });

  it('returns no detail ids for a would outcome', async () => {
    const h = testGate({ modes: ALL_DRY });
    const t = h.task('reviews');
    const out = await ask(h, t, { action: 'post_mr_comment', body: 'x' });
    assert.equal(out.detail, null);
    assert.equal(out.reason, null);
  });

  it('still refuses what live would refuse', async () => {
    const h = testGate({
      modes: ALL_DRY,
      routes: [
        [
          'GET ^projects/metarouter%2Fion/jobs/88$',
          () => ({ id: 88, name: 'unit', status: 'failed', pipeline: { id: 777, sha: HEAD_SHA, ref: 'r' } }),
        ],
      ],
    });
    const t = h.task('pipelines');
    const out = await ask(h, t, { action: 'retry_job', job: 88 });
    assert.equal(out.result, 'refused');
    assert.equal(h.store.actions.forTask(t.handle)[0]?.result, 'refused');
  });

  it('keeps the review text for Mike to read', async () => {
    const h = testGate({ modes: ALL_DRY });
    const t = h.task('reviews');
    await ask(h, t, {
      action: 'post_review_note',
      head_sha: HEAD_SHA,
      file: 'a.ts',
      new_line: 1,
      body: 'Please rename',
    });
    const row = h.store.actions.forTask(t.handle)[0];
    assert.equal(row?.result, 'would');
    assert.ok(row?.detail?.startsWith(GENERATED_NOTE_LINE));
    assert.ok(row?.detail?.endsWith('Please rename'));
  });

  it('lets a would reply unlock a would resolve', async () => {
    const h = testGate({ modes: ALL_DRY });
    const t = h.task('mr-comments');
    assert.equal((await ask(h, t, { action: 'reply_to_thread', thread: 'd1', body: 'x' })).result, 'would');
    assert.equal((await ask(h, t, { action: 'resolve_thread', thread: 'd1' })).result, 'would');
  });

  it('does not let a would reply unlock a live resolve', async () => {
    const h = testGate({ modes: ALL_DRY });
    const t = h.task('mr-comments');
    await ask(h, t, { action: 'reply_to_thread', thread: 'd1', body: 'x' });
    h.modes.set('mr-comments', 'live');
    const out = await ask(h, t, { action: 'resolve_thread', thread: 'd1' });
    assert.equal(out.result, 'refused');
    assert.equal(h.fake.writes().length, 0);
  });

  it('lowers a live job when the run started in dry-run', async () => {
    const h = testGate();
    const t = h.task('reviews');
    const out = await ask(h, t, { action: 'post_mr_comment', body: 'x' }, 'dry-run');
    assert.equal(out.result, 'would');
    assert.equal(h.fake.writes().length, 0);
  });

  it('does not raise a dry-run job when the run says live', async () => {
    const h = testGate({ modes: { reviews: 'dry-run' } });
    const t = h.task('reviews');
    const out = await ask(h, t, { action: 'post_mr_comment', body: 'x' }, 'live');
    assert.equal(out.result, 'would');
    assert.equal(h.fake.writes().length, 0);
  });

  it('reads the job mode again on every request', async () => {
    const h = testGate({ modes: { reviews: 'dry-run' } });
    const t = h.task('reviews');
    assert.equal((await ask(h, t, { action: 'post_mr_comment', body: 'a' })).result, 'would');
    h.modes.set('reviews', 'live');
    assert.equal((await ask(h, t, { action: 'post_mr_comment', body: 'b' })).result, 'done');
    assert.equal(h.fake.writes().length, 1);
    h.modes.set('reviews', 'dry-run');
    assert.equal((await ask(h, t, { action: 'post_mr_comment', body: 'c' })).result, 'would');
    assert.equal(h.fake.writes().length, 1);
  });
});
