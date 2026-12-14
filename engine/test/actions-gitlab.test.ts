import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { GENERATED_NOTE_LINE } from '../src/actions/generated-note.js';
import { ALLOWED_WRITES, assertWriteAllowed } from '../src/gitlab/write-guard.js';
import { FakeGitLab } from './support/fake-gitlab.js';
import { DEFAULT_REF, HEAD_SHA, testGate } from './support/gate.js';
import { restoreRoot } from './support/temp-root.js';

type Harness = ReturnType<typeof testGate>;
type Task = { handle: string; runId: number };

const P = 'projects/metarouter%2Fion';
const MR = `${P}/merge_requests/4657`;

function ask(h: Harness, t: Task, raw: Record<string, unknown>) {
  return h.gate.request({ task: t.handle, runId: t.runId, origin: 'agent' }, { ref: DEFAULT_REF, ...raw });
}

function lastWrite(h: Harness) {
  const w = h.fake.writes();
  return w[w.length - 1];
}

function bodyOf(h: Harness): Record<string, unknown> {
  return (lastWrite(h)?.body ?? {}) as Record<string, unknown>;
}

describe('GitLab actions in live mode', () => {
  afterEach(() => restoreRoot());

  it('replies to a thread with the generated note and logs the sent body', async () => {
    const h = testGate();
    const t = h.task('mr-comments');
    const out = await ask(h, t, { action: 'reply_to_thread', thread: 'd1', body: 'Fixed' });
    assert.equal(out.result, 'done');
    assert.deepEqual(out.detail, { note_id: 91 });
    assert.equal(h.fake.writes().length, 1);
    const w = lastWrite(h);
    assert.equal(w?.method, 'POST');
    assert.equal(w?.path, `${MR}/discussions/d1/notes`);
    const sent = (bodyOf(h)['body'] as string) ?? '';
    assert.ok(sent.startsWith(`${GENERATED_NOTE_LINE}\n\n`));
    assert.ok(sent.endsWith('Fixed'));
    const row = h.store.actions.forTask(t.handle)[0];
    assert.equal(row?.result, 'done');
    assert.equal(row?.detail, sent);
    assert.equal(row?.target, 'metarouter/ion!4657 thread d1');
  });

  it('refuses a reply to a missing thread without writing', async () => {
    const h = testGate({ routes: [['GET ^' + MR + '/discussions/d1$', () => FakeGitLab.reply(404, {})]] });
    const t = h.task('mr-comments');
    const out = await ask(h, t, { action: 'reply_to_thread', thread: 'd1', body: 'x' });
    assert.equal(out.result, 'refused');
    assert.match(out.reason ?? '', /thread not found on this MR/);
    assert.equal(h.fake.writes().length, 0);
  });

  it('refuses a reply to a single-comment thread', async () => {
    const h = testGate({
      routes: [['GET ^' + MR + '/discussions/d1$', () => ({ id: 'd1', individual_note: true, notes: [{ id: 11 }] })]],
    });
    const t = h.task('mr-comments');
    const out = await ask(h, t, { action: 'reply_to_thread', thread: 'd1', body: 'x' });
    assert.equal(out.result, 'refused');
    assert.match(out.reason ?? '', /single comment/);
  });

  it('refuses a discussion reply that lacks an id and notes', async () => {
    const h = testGate({ routes: [['GET ^' + MR + '/discussions/d1$', () => ({ nope: 1 })]] });
    const t = h.task('mr-comments');
    const out = await ask(h, t, { action: 'reply_to_thread', thread: 'd1', body: 'x' });
    assert.equal(out.result, 'refused');
    assert.match(out.reason ?? '', /could not check the target/);
  });

  it('refuses to resolve a thread Friday has not responded to', async () => {
    const h = testGate();
    const t = h.task('mr-comments');
    const out = await ask(h, t, { action: 'resolve_thread', thread: 'd1' });
    assert.equal(out.result, 'refused');
    assert.equal(h.fake.writes().length, 0);
  });

  it('resolves a thread after a reply', async () => {
    const h = testGate();
    const t = h.task('mr-comments');
    await ask(h, t, { action: 'reply_to_thread', thread: 'd1', body: 'x' });
    const out = await ask(h, t, { action: 'resolve_thread', thread: 'd1' });
    assert.equal(out.result, 'done');
    const w = lastWrite(h);
    assert.equal(w?.method, 'PUT');
    assert.equal(w?.path, `${MR}/discussions/d1`);
    assert.deepEqual(w?.body, { resolved: true });
  });

  it('resolves a thread after an award on one of its notes', async () => {
    const h = testGate();
    const t = h.task('mr-comments');
    const award = await ask(h, t, { action: 'award_emoji', note: 11, name: 'thumbsup', thread: 'd1' });
    assert.equal(award.result, 'done');
    const out = await ask(h, t, { action: 'resolve_thread', thread: 'd1' });
    assert.equal(out.result, 'done');
  });

  it('does not count an award that named no thread as a response', async () => {
    const h = testGate();
    const t = h.task('mr-comments');
    await ask(h, t, { action: 'award_emoji', note: 11, name: 'thumbsup' });
    const out = await ask(h, t, { action: 'resolve_thread', thread: 'd1' });
    assert.equal(out.result, 'refused');
  });

  it('does not count a reply to a different thread', async () => {
    const h = testGate({
      routes: [
        [
          'GET ^' + MR + '/discussions/d2$',
          () => ({ id: 'd2', individual_note: false, notes: [{ id: 21, resolvable: true }] }),
        ],
        ['POST ^' + MR + '/discussions/d2/notes$', () => FakeGitLab.reply(201, { id: 93 })],
      ],
    });
    const t = h.task('mr-comments');
    await ask(h, t, { action: 'reply_to_thread', thread: 'd2', body: 'x' });
    const out = await ask(h, t, { action: 'resolve_thread', thread: 'd1' });
    assert.equal(out.result, 'refused');
  });

  it('resolves after a reply made by an earlier task on the same ref', async () => {
    const h = testGate();
    const first = h.task('mr-comments');
    await ask(h, first, { action: 'reply_to_thread', thread: 'd1', body: 'x' });
    h.store.tasks.close(first.handle, 'done');
    const second = h.task('mr-comments');
    const out = await ask(h, second, { action: 'resolve_thread', thread: 'd1' });
    assert.equal(out.result, 'done');
  });

  it('does not count a reply on another merge request', async () => {
    const h = testGate({
      routes: [
        ['GET ^projects/metarouter%2Fion/merge_requests/9$', () => ({ iid: 9 })],
        ['GET ^projects/metarouter%2Fion/merge_requests/9/discussions/d1$', () => ({ id: 'd1', notes: [{ id: 1 }] })],
        [
          'POST ^projects/metarouter%2Fion/merge_requests/9/discussions/d1/notes$',
          () => FakeGitLab.reply(201, { id: 1 }),
        ],
      ],
    });
    const other = h.task('mr-comments', 'metarouter/ion!9');
    const sent = await h.gate.request(
      { task: other.handle, runId: other.runId, origin: 'agent' },
      { action: 'reply_to_thread', ref: 'metarouter/ion!9', thread: 'd1', body: 'x' },
    );
    assert.equal(sent.result, 'done');
    const t = h.task('mr-comments');
    const out = await ask(h, t, { action: 'resolve_thread', thread: 'd1' });
    assert.equal(out.result, 'refused');
  });

  it('refuses to resolve a thread with nothing resolvable', async () => {
    const h = testGate({
      routes: [
        [
          'GET ^' + MR + '/discussions/d1$',
          () => ({ id: 'd1', individual_note: false, notes: [{ id: 11, resolvable: false }] }),
        ],
      ],
    });
    const t = h.task('mr-comments');
    const out = await ask(h, t, { action: 'resolve_thread', thread: 'd1' });
    assert.equal(out.result, 'refused');
    assert.match(out.reason ?? '', /nothing to resolve/);
  });

  it('awards an emoji on a note in the thread', async () => {
    const h = testGate();
    const t = h.task('mr-comments');
    const out = await ask(h, t, { action: 'award_emoji', note: 12, name: 'thumbsup', thread: 'd1' });
    assert.equal(out.result, 'done');
    assert.equal(lastWrite(h)?.path, `${MR}/notes/12/award_emoji`);
    assert.deepEqual(lastWrite(h)?.body, { name: 'thumbsup' });
    const row = h.store.actions.forTask(t.handle)[0];
    assert.equal(row?.scope, 'thread:d1');
    assert.equal(row?.detail, ':thumbsup:');
  });

  it('awards an emoji on a note read directly when no thread is given', async () => {
    const h = testGate();
    const t = h.task('mr-comments');
    const out = await ask(h, t, { action: 'award_emoji', note: 11, name: 'tada' });
    assert.equal(out.result, 'done');
    assert.equal(h.store.actions.forTask(t.handle)[0]?.scope, null);
  });

  it('refuses an award on a note that is not in the thread', async () => {
    const h = testGate();
    const t = h.task('mr-comments');
    const out = await ask(h, t, { action: 'award_emoji', note: 99, name: 'thumbsup', thread: 'd1' });
    assert.equal(out.result, 'refused');
    assert.match(out.reason ?? '', /not part of that thread/);
    assert.equal(h.fake.writes().length, 0);
  });

  it('refuses an award on a note that does not exist', async () => {
    const h = testGate({ routes: [['GET ^' + MR + '/notes/11$', () => FakeGitLab.reply(404, {})]] });
    const t = h.task('mr-comments');
    const out = await ask(h, t, { action: 'award_emoji', note: 11, name: 'thumbsup' });
    assert.equal(out.result, 'refused');
    assert.match(out.reason ?? '', /note not found/);
  });

  it('posts a review note using the diff refs from GitLab', async () => {
    const h = testGate();
    const t = h.task('reviews');
    const out = await ask(h, t, {
      action: 'post_review_note',
      head_sha: HEAD_SHA,
      file: 'src/a.ts',
      new_line: 3,
      body: 'nit',
    });
    assert.equal(out.result, 'done');
    assert.deepEqual(out.detail, { discussion_id: 'd9' });
    const w = lastWrite(h);
    assert.equal(w?.path, `${MR}/discussions`);
    const body = bodyOf(h);
    assert.ok((body['body'] as string).startsWith(GENERATED_NOTE_LINE));
    assert.deepEqual(body['position'], {
      position_type: 'text',
      base_sha: 'b'.repeat(40),
      start_sha: 'c'.repeat(40),
      head_sha: HEAD_SHA,
      new_path: 'src/a.ts',
      old_path: 'src/a.ts',
      new_line: 3,
    });
    assert.equal(h.store.actions.forTask(t.handle)[0]?.target, 'metarouter/ion!4657 src/a.ts:3 (new)');
  });

  it('posts an old-side review note with a separate old path', async () => {
    const h = testGate();
    const t = h.task('reviews');
    await ask(h, t, {
      action: 'post_review_note',
      head_sha: HEAD_SHA,
      file: 'src/new.ts',
      old_path: 'src/old.ts',
      old_line: 7,
      body: 'x',
    });
    const position = bodyOf(h)['position'] as Record<string, unknown>;
    assert.equal(position['old_path'], 'src/old.ts');
    assert.equal(position['new_path'], 'src/new.ts');
    assert.equal(position['old_line'], 7);
    assert.ok(!('new_line' in position));
  });

  it('refuses a review note on a moved head', async () => {
    const h = testGate();
    const t = h.task('reviews');
    const out = await ask(h, t, {
      action: 'post_review_note',
      head_sha: 'f'.repeat(40),
      file: 'src/a.ts',
      new_line: 3,
      body: 'x',
    });
    assert.equal(out.result, 'refused');
    assert.match(out.reason ?? '', /the MR head moved to aaaaaaaa/);
    assert.equal(h.fake.writes().length, 0);
  });

  it('refuses a review note when the MR has no diff refs', async () => {
    const h = testGate({
      routes: [
        [
          'GET ^' + MR + '$',
          () => ({
            iid: 4657,
            state: 'opened',
            sha: HEAD_SHA,
            source_branch: 's',
            target_branch: 't',
            author: { id: 1, username: 'u' },
          }),
        ],
      ],
    });
    const t = h.task('reviews');
    const out = await ask(h, t, { action: 'post_review_note', head_sha: HEAD_SHA, file: 'a', new_line: 1, body: 'x' });
    assert.equal(out.result, 'refused');
  });

  const badReviews: [string, Record<string, unknown>][] = [
    ['parent path', { file: '../x', new_line: 1 }],
    ['absolute path', { file: '/etc/x', new_line: 1 }],
    ['embedded parent segment', { file: 'a/../b', new_line: 1 }],
    ['NUL in path', { file: 'a\0b', new_line: 1 }],
    ['path too long', { file: 'a'.repeat(501), new_line: 1 }],
    ['no line', { file: 'src/a.ts' }],
    ['zero line', { file: 'src/a.ts', new_line: 0 }],
    ['bad old path', { file: 'src/a.ts', new_line: 1, old_path: '../y' }],
    ['short sha', { file: 'src/a.ts', new_line: 1, head_sha: 'abc' }],
  ];
  for (const [name, fields] of badReviews) {
    it(`refuses a review note with ${name}`, async () => {
      const h = testGate();
      const t = h.task('reviews');
      const out = await ask(h, t, { action: 'post_review_note', head_sha: HEAD_SHA, body: 'x', ...fields });
      assert.equal(out.result, 'refused');
      assert.equal(h.fake.writes().length, 0);
    });
  }

  it('posts an MR comment with the generated note', async () => {
    const h = testGate();
    const t = h.task('reviews');
    const out = await ask(h, t, { action: 'post_mr_comment', body: 'Summary' });
    assert.equal(out.result, 'done');
    assert.deepEqual(out.detail, { note_id: 92 });
    assert.equal(lastWrite(h)?.path, `${MR}/notes`);
    assert.ok((bodyOf(h)['body'] as string).startsWith(GENERATED_NOTE_LINE));
  });

  it('refuses an MR comment when the MR does not exist', async () => {
    const h = testGate({ routes: [['GET ^' + MR + '$', () => FakeGitLab.reply(404, {})]] });
    const t = h.task('reviews');
    const out = await ask(h, t, { action: 'post_mr_comment', body: 'x' });
    assert.equal(out.result, 'refused');
    assert.equal(h.fake.writes().length, 0);
  });

  it('retries a failed job in this merge request', async () => {
    const h = testGate();
    const t = h.task('pipelines');
    const out = await ask(h, t, { action: 'retry_job', job: 88 });
    assert.equal(out.result, 'done');
    assert.deepEqual(out.detail, { job_id: 89 });
    assert.equal(lastWrite(h)?.path, `${P}/jobs/88/retry`);
    const row = h.store.actions.forTask(t.handle)[0];
    assert.equal(row?.scope, `${HEAD_SHA}:unit`);
    assert.equal(row?.target, 'metarouter/ion!4657 job unit (88)');
  });

  it('retries a canceled job', async () => {
    const h = testGate({
      routes: [
        [
          'GET ^' + P + '/jobs/88$',
          () => ({ id: 88, name: 'unit', status: 'canceled', pipeline: { id: 500, sha: HEAD_SHA, ref: 'r' } }),
        ],
      ],
    });
    const t = h.task('pipelines');
    assert.equal((await ask(h, t, { action: 'retry_job', job: 88 })).result, 'done');
  });

  it('refuses a retry of a job from another merge request', async () => {
    const h = testGate({
      routes: [
        [
          'GET ^' + P + '/jobs/88$',
          () => ({ id: 88, name: 'unit', status: 'failed', pipeline: { id: 777, sha: HEAD_SHA, ref: 'r' } }),
        ],
      ],
    });
    const t = h.task('pipelines');
    const out = await ask(h, t, { action: 'retry_job', job: 88 });
    assert.equal(out.result, 'refused');
    assert.match(out.reason ?? '', /not in a pipeline of this MR/);
    assert.equal(h.fake.writes().length, 0);
  });

  for (const status of ['success', 'running', 'pending']) {
    it(`refuses a retry of a ${status} job`, async () => {
      const h = testGate({
        routes: [
          [
            'GET ^' + P + '/jobs/88$',
            () => ({ id: 88, name: 'unit', status, pipeline: { id: 500, sha: HEAD_SHA, ref: 'r' } }),
          ],
        ],
      });
      const t = h.task('pipelines');
      const out = await ask(h, t, { action: 'retry_job', job: 88 });
      assert.equal(out.result, 'refused');
      assert.match(out.reason ?? '', new RegExp(status));
    });
  }

  it('refuses a retry when the job has no pipeline', async () => {
    const h = testGate({ routes: [['GET ^' + P + '/jobs/88$', () => ({ id: 88, name: 'unit', status: 'failed' })]] });
    const t = h.task('pipelines');
    const out = await ask(h, t, { action: 'retry_job', job: 88 });
    assert.equal(out.result, 'refused');
  });

  it('rebases an open merge request', async () => {
    const h = testGate();
    const t = h.task('rebases');
    const out = await ask(h, t, { action: 'rebase_mr' });
    assert.equal(out.result, 'done');
    assert.equal(lastWrite(h)?.method, 'PUT');
    assert.equal(lastWrite(h)?.path, `${MR}/rebase`);
  });

  it('refuses a rebase while one is running', async () => {
    const h = testGate({
      routes: [
        [
          'GET ^' + MR + '$',
          () => ({
            iid: 4657,
            state: 'opened',
            sha: HEAD_SHA,
            source_branch: 's',
            target_branch: 't',
            author: { id: 1, username: 'u' },
            rebase_in_progress: true,
          }),
        ],
      ],
    });
    const t = h.task('rebases');
    const out = await ask(h, t, { action: 'rebase_mr' });
    assert.equal(out.result, 'refused');
    assert.match(out.reason ?? '', /already running/);
  });

  for (const state of ['merged', 'closed']) {
    it(`refuses a rebase of a ${state} merge request`, async () => {
      const h = testGate({
        routes: [
          [
            'GET ^' + MR + '$',
            () => ({
              iid: 4657,
              state,
              sha: HEAD_SHA,
              source_branch: 's',
              target_branch: 't',
              author: { id: 1, username: 'u' },
            }),
          ],
        ],
      });
      const t = h.task('rebases');
      const out = await ask(h, t, { action: 'rebase_mr' });
      assert.equal(out.result, 'refused');
      assert.match(out.reason ?? '', new RegExp(state));
    });
  }

  it('records a server error as refused and says it may have been applied', async () => {
    const h = testGate({ routes: [['POST ^' + MR + '/notes$', () => FakeGitLab.reply(500, 'oops')]] });
    const t = h.task('reviews');
    const out = await ask(h, t, { action: 'post_mr_comment', body: 'x' });
    assert.equal(out.result, 'refused');
    assert.match(out.reason ?? '', /^GitLab error/);
    assert.match(out.reason ?? '', /may have been applied/);
    assert.equal(h.store.actions.forTask(t.handle)[0]?.result, 'refused');
  });

  it('records a client error as refused without the maybe-applied note', async () => {
    const h = testGate({ routes: [['POST ^' + MR + '/notes$', () => FakeGitLab.reply(403, 'no')]] });
    const t = h.task('reviews');
    const out = await ask(h, t, { action: 'post_mr_comment', body: 'x' });
    assert.equal(out.result, 'refused');
    assert.match(out.reason ?? '', /^GitLab error/);
    assert.doesNotMatch(out.reason ?? '', /may have been applied/);
  });

  it('records a rate limit as refused naming the retry time', async () => {
    const h = testGate({
      routes: [['POST ^' + MR + '/notes$', () => FakeGitLab.reply(429, '', { 'retry-after': '1' })]],
    });
    const t = h.task('reviews');
    const out = await ask(h, t, { action: 'post_mr_comment', body: 'x' });
    assert.equal(out.result, 'refused');
    assert.match(out.reason ?? '', /^GitLab error.*rate limiting requests until \d{4}-\d\d-\d\dT/);
  });

  it('keeps every write on the allowed list and every post carrying the note', async () => {
    const h = testGate();
    const reviews = h.task('reviews');
    const comments = h.task('mr-comments');
    const pipelines = h.task('pipelines');
    const rebases = h.task('rebases');
    const adhoc = h.task('ad-hoc');
    const outcomes = [
      await ask(h, reviews, { action: 'post_review_note', head_sha: HEAD_SHA, file: 'a.ts', new_line: 1, body: 'x' }),
      await ask(h, reviews, { action: 'post_mr_comment', body: 'x' }),
      await ask(h, comments, { action: 'reply_to_thread', thread: 'd1', body: 'x' }),
      await ask(h, comments, { action: 'resolve_thread', thread: 'd1' }),
      await ask(h, comments, { action: 'award_emoji', note: 11, name: 'tada' }),
      await ask(h, pipelines, { action: 'retry_job', job: 88 }),
      await ask(h, rebases, { action: 'rebase_mr' }),
      await ask(h, adhoc, { action: 'post_mr_comment', body: 'y' }),
    ];
    assert.deepEqual(
      outcomes.map((o) => o.result),
      Array(8).fill('done'),
    );
    const writes = h.fake.writes();
    assert.equal(writes.length, 8);
    const names = writes.map((w) => assertWriteAllowed(w.method, w.path, w.body));
    assert.deepEqual(
      names,
      outcomes.map((o) => o.action),
    );
    for (const n of names) assert.ok(ALLOWED_WRITES.some((a) => a.endpoint === n));
    for (const w of writes) {
      const body = (w.body ?? {}) as Record<string, unknown>;
      if ('body' in body) assert.ok((body['body'] as string).startsWith(GENERATED_NOTE_LINE));
    }
    assert.equal(writes.filter((w) => w.body !== undefined && 'body' in (w.body as Record<string, unknown>)).length, 4);
  });
});
