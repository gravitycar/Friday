import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { ActionHandler } from '../src/actions/types.js';
import { mrCommentsChecks } from '../src/jobs/mr-comments/checks.js';
import { encodePromptValues } from '../src/runs/prompt.js';
import { DEFAULT_REF, testGate } from './support/gate.js';
import { sortValues } from './support/mr-comments.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

function threadRequest(action: 'reply_to_thread' | 'resolve_thread' | 'award_emoji', ref: string, thread = 'd1') {
  if (action === 'reply_to_thread') return { action, ref, thread, body: 'x' };
  if (action === 'award_emoji') return { action, ref, thread, note: 11, name: 'thumbsup' };
  return { action, ref, thread };
}

const pushStub: ActionHandler = {
  action: 'push_branch',
  parse: (raw) => ({ action: 'push_branch', ref: String(raw['ref']) }),
  target: () => 'metarouter/ion:s',
  prepare: () =>
    Promise.resolve({ target: 'metarouter/ion:s', scope: null, detail: null, perform: () => Promise.resolve(null) }),
};

async function rig(threadIds: string[] = ['d1'], opts: { friday?: boolean } = {}) {
  const h = testGate({ checks: { 'mr-comments': mrCommentsChecks } });
  if (opts.friday === true) {
    const owner = h.task('mr-comments', DEFAULT_REF, { prompt: encodePromptValues(sortValues(['d1'])) });
    const out = await h.gate.request(
      { task: owner.handle, runId: owner.runId, origin: 'agent' },
      threadRequest('reply_to_thread', DEFAULT_REF),
    );
    assert.equal(out.result, 'done');
    h.store.tasks.close(owner.handle, 'done-auto');
  }
  const prompt = encodePromptValues(sortValues(threadIds));
  const mine = h.task('mr-comments', DEFAULT_REF, { prompt });
  return { h, mine };
}

describe('mr-comments gate checks', () => {
  it('lets an agent act on a thread of its own task: award, then resolve', async () => {
    const { h, mine } = await rig();
    const ctx = { task: mine.handle, runId: mine.runId, origin: 'agent' as const };
    const award = await h.gate.request(ctx, {
      action: 'award_emoji',
      ref: DEFAULT_REF,
      thread: 'd1',
      note: 11,
      name: 'thumbsup',
    });
    const resolve = await h.gate.request(ctx, { action: 'resolve_thread', ref: DEFAULT_REF, thread: 'd1' });
    assert.equal(award.result, 'done');
    assert.equal(resolve.result, 'done');
    assert.equal(h.fake.writes().length, 2);
  });

  it('lets an agent reply on its own thread', async () => {
    const { h, mine } = await rig();
    const out = await h.gate.request(
      { task: mine.handle, runId: mine.runId, origin: 'agent' },
      { action: 'reply_to_thread', ref: DEFAULT_REF, thread: 'd1', body: 'Because it is cached.' },
    );
    assert.equal(out.result, 'done');
    assert.deepEqual(
      h.store.actions.forTask(mine.handle).map((a) => `${a.action}:${a.result}`),
      ['reply_to_thread:done'],
    );
    assert.equal(h.fake.writes().length, 1);
  });

  for (const action of ['reply_to_thread', 'resolve_thread', 'award_emoji'] as const) {
    it(`refuses ${action} on a thread outside the task`, async () => {
      const { h, mine } = await rig(['aa'], { friday: true });
      const before = h.fake.writes().length;
      const out = await h.gate.request(
        { task: mine.handle, runId: mine.runId, origin: 'agent' },
        threadRequest(action, DEFAULT_REF),
      );
      assert.equal(out.result, 'refused');
      assert.match(out.reason ?? '', /thread d1 is not one of this task's threads/);
      assert.equal(h.fake.writes().length, before);
    });
  }

  it('refuses award_emoji with no thread', async () => {
    const { h, mine } = await rig();
    const out = await h.gate.request(
      { task: mine.handle, runId: mine.runId, origin: 'agent' },
      { action: 'award_emoji', ref: DEFAULT_REF, note: 11, name: 'thumbsup' },
    );
    assert.equal(out.result, 'refused');
    assert.match(out.reason ?? '', /award_emoji needs the thread/);
  });

  for (const action of ['reply_to_thread', 'resolve_thread', 'award_emoji'] as const) {
    it(`refuses ${action} from the fix task's outbox`, async () => {
      const { h, mine } = await rig(['d1'], { friday: true });
      const before = h.fake.writes().length;
      const out = await h.gate.request(
        { task: mine.handle, runId: mine.runId, origin: 'outbox' },
        threadRequest(action, DEFAULT_REF),
      );
      assert.equal(out.result, 'refused');
      assert.match(out.reason ?? '', /hands back commits only/);
      assert.equal(h.fake.writes().length, before);
    });
  }

  it('refuses a reply from a task whose thread list cannot be read', async () => {
    const h = testGate({ checks: { 'mr-comments': mrCommentsChecks } });
    const t = h.task('mr-comments', DEFAULT_REF, { prompt: 'not encoded values' });
    const out = await h.gate.request(
      { task: t.handle, runId: t.runId, origin: 'agent' },
      { action: 'reply_to_thread', ref: DEFAULT_REF, thread: 'd1', body: 'x' },
    );
    assert.equal(out.result, 'refused');
  });

  it('refuses a push on a task with no parent', async () => {
    const h = testGate({ checks: { 'mr-comments': mrCommentsChecks }, handlers: { push_branch: pushStub } });
    const mine = h.task('mr-comments', DEFAULT_REF, { prompt: encodePromptValues(sortValues(['d1'])) });
    const out = await h.gate.request(
      { task: mine.handle, runId: mine.runId, origin: 'outbox' },
      { action: 'push_branch', ref: DEFAULT_REF, branch: 's', commit: 'a'.repeat(40) },
    );
    assert.equal(out.result, 'refused');
    assert.match(out.reason ?? '', /push_branch is only for the fix task/);
  });

  it('refuses outward actions the job does not list', async () => {
    const { h, mine } = await rig();
    const out = await h.gate.request(
      { task: mine.handle, runId: mine.runId, origin: 'agent' },
      { action: 'post_mr_comment', ref: DEFAULT_REF, body: 'x' },
    );
    assert.equal(out.result, 'refused');
  });

  it('keeps a check refusal from a task that belongs to the same MR but another job', async () => {
    const h = testGate({ checks: { 'mr-comments': mrCommentsChecks } });
    const t = h.task('pipelines');
    const out = await h.gate.request(
      { task: t.handle, runId: t.runId, origin: 'agent' },
      { action: 'reply_to_thread', ref: DEFAULT_REF, thread: 'd1', body: 'x' },
    );
    assert.equal(out.result, 'refused');
  });

  for (const action of ['reply_to_thread', 'resolve_thread', 'award_emoji'] as const) {
    it(`refuses ${action} on another merge request than the task's own`, async () => {
      const { h, mine } = await rig();
      const out = await h.gate.request(
        { task: mine.handle, runId: mine.runId, origin: 'agent' },
        threadRequest(action, 'metarouter/roost!12'),
      );
      assert.equal(out.result, 'refused');
      assert.equal(h.fake.writes().length, 0);
    });
  }
});
