import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { ActionOutcome } from '../src/actions/types.js';
import { mrCommentsChecks } from '../src/jobs/mr-comments/checks.js';
import { createFixChild } from '../src/jobs/mr-comments/fix-child.js';
import { MAX_REPLY_CHARS, mrCommentsFinishHook, parseThreadReport } from '../src/jobs/mr-comments/finish-hook.js';
import { createLogger } from '../src/log.js';
import { FakeGitLab } from './support/fake-gitlab.js';
import { DEFAULT_REF, testGate } from './support/gate.js';
import { sortParent } from './support/mr-comments.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

const log = createLogger({ name: 'test', sink: () => undefined });

function pushOutcome(result: 'done' | 'would' | 'refused', pushed?: string): ActionOutcome {
  return {
    action: 'push_branch',
    result,
    target: 'metarouter/ion:feat',
    reason: null,
    detail: pushed === undefined ? null : { pushed },
  };
}

function rig(opts: { routes?: Parameters<typeof testGate>[0] } = {}) {
  const h = testGate({ ...opts.routes, checks: { 'mr-comments': mrCommentsChecks } });
  const parent = sortParent(h.store, ['d1'], { ref: DEFAULT_REF });
  h.store.tasks.markInProgress(parent.handle);
  const child = createFixChild(h.store, parent, {
    summary: 'rename',
    threads: [{ thread: 'd1', plan: 'Rename x.' }],
  });
  const hook = mrCommentsFinishHook({ store: h.store, gate: h.gate, log });
  const finish = (notes: string) => ({ status: 'done-auto' as const, notes });
  return { h, parent, child, hook, finish };
}

describe('parseThreadReport', () => {
  it('reads fixed lines and not-fixed lines, ignoring case', () => {
    const r = parseThreadReport('Thread aa: renamed x\nThread bb: Not fixed: needs design\nother text');
    assert.deepEqual(r.get('aa'), { fixed: true, text: 'renamed x' });
    assert.deepEqual(r.get('bb'), { fixed: false, reason: 'needs design' });
    assert.equal(r.size, 2);
  });

  it('lets a later line for the same thread win', () => {
    const r = parseThreadReport('Thread aa: first\nThread aa: not fixed: broke a test');
    assert.deepEqual(r.get('aa'), { fixed: false, reason: 'broke a test' });
  });

  it('ignores a line with a non-hex id or a missing colon', () => {
    assert.equal(parseThreadReport('Thread zz: x\nThread aa x').size, 0);
  });
});

describe('mrCommentsFinishHook', () => {
  it('replies with the short sha and resolves each fixed thread, as the parent', async () => {
    const r = rig();
    await r.hook(
      r.h.store.tasks.get(r.child.handle),
      [pushOutcome('done', 'abcdef0123456789')],
      r.finish('Thread d1: renamed x to count'),
    );
    const rows = r.h.store.actions.forTask(r.parent.handle);
    assert.deepEqual(
      rows.map((a) => [a.action, a.result]),
      [
        ['reply_to_thread', 'done'],
        ['resolve_thread', 'done'],
      ],
    );
    const reply = r.h.fake.writes()[0];
    assert.match(JSON.stringify(reply?.body), /Fixed in abcdef01: renamed x to count/);
    assert.equal(r.h.store.tasks.get(r.parent.handle).status, 'in progress');
    assert.deepEqual(r.h.store.actions.forTask(r.child.handle), []);
  });

  it('records would for the replies when the push was a dry run and writes nothing', async () => {
    const r = rig();
    await r.hook(r.h.store.tasks.get(r.child.handle), [pushOutcome('would')], r.finish('Thread d1: renamed x'));
    const rows = r.h.store.actions.forTask(r.parent.handle);
    assert.deepEqual(
      rows.map((a) => [a.action, a.result]),
      [
        ['reply_to_thread', 'would'],
        ['resolve_thread', 'would'],
      ],
    );
    assert.equal(r.h.fake.writes().length, 0);
    assert.match(rows[0]?.detail ?? '', /^[^]*Fixed: renamed x/);
  });

  it('cuts a long reply text', async () => {
    const r = rig();
    await r.hook(
      r.h.store.tasks.get(r.child.handle),
      [pushOutcome('done', 'a'.repeat(40))],
      r.finish(`Thread d1: ${'y'.repeat(3_000)}`),
    );
    const body = (JSON.stringify(r.h.fake.writes()[0]?.body) ?? '').replace(/\\n/g, '');
    assert.ok(body.includes('y'.repeat(MAX_REPLY_CHARS - 1) + '…'));
    assert.ok(!body.includes('y'.repeat(MAX_REPLY_CHARS)));
  });

  it('sends no reply for a thread not fixed and escalates the parent with the reason', async () => {
    const r = rig();
    await r.hook(
      r.h.store.tasks.get(r.child.handle),
      [pushOutcome('done', 'a'.repeat(40))],
      r.finish('Thread d1: not fixed: needs a design call'),
    );
    assert.deepEqual(r.h.store.actions.forTask(r.parent.handle), []);
    const parent = r.h.store.tasks.get(r.parent.handle);
    assert.equal(parent.status, 'needs feedback');
    assert.match(parent.notes, /Thread d1 was not fixed: needs a design call/);
    assert.match(parent.notes, /The fix task Fix threads ion!4657, rename left these threads for you/);
    assert.equal(r.h.fake.writes().length, 0);
  });

  it('escalates when the fix task did not report on a thread', async () => {
    const r = rig();
    await r.hook(r.h.store.tasks.get(r.child.handle), [pushOutcome('done', 'a'.repeat(40))], r.finish('All done.'));
    const parent = r.h.store.tasks.get(r.parent.handle);
    assert.equal(parent.status, 'needs feedback');
    assert.match(parent.notes, /Thread d1: the fix task did not report on this thread/);
    assert.deepEqual(r.h.store.actions.forTask(r.parent.handle), []);
  });

  it('sends no reply when the fix task claims a fix but handed back no commits', async () => {
    const r = rig();
    await r.hook(r.h.store.tasks.get(r.child.handle), [], r.finish('Thread d1: renamed x'));
    const parent = r.h.store.tasks.get(r.parent.handle);
    assert.equal(parent.status, 'needs feedback');
    assert.match(parent.notes, /handed back no commits/);
    assert.deepEqual(r.h.store.actions.forTask(r.parent.handle), []);
  });

  it('does not count a refused push as commits handed back', async () => {
    const r = rig();
    await r.hook(r.h.store.tasks.get(r.child.handle), [pushOutcome('refused')], r.finish('Thread d1: renamed x'));
    assert.equal(r.h.store.tasks.get(r.parent.handle).status, 'needs feedback');
    assert.deepEqual(r.h.store.actions.forTask(r.parent.handle), []);
  });

  it('skips the resolve and escalates when the reply is refused', async () => {
    const r = rig({
      routes: {
        routes: [['POST /discussions/d1/notes$', () => FakeGitLab.reply(500, { message: 'boom' })]],
      },
    });
    await r.hook(
      r.h.store.tasks.get(r.child.handle),
      [pushOutcome('done', 'a'.repeat(40))],
      r.finish('Thread d1: renamed x'),
    );
    const rows = r.h.store.actions.forTask(r.parent.handle);
    assert.deepEqual(
      rows.map((a) => [a.action, a.result]),
      [['reply_to_thread', 'refused']],
    );
    const parent = r.h.store.tasks.get(r.parent.handle);
    assert.equal(parent.status, 'needs feedback');
    assert.match(parent.notes, /Thread d1: Friday could not reply/);
  });

  it('does nothing for a task without a parent', async () => {
    const h = testGate({ checks: { 'mr-comments': mrCommentsChecks } });
    const top = sortParent(h.store, ['d1'], { ref: DEFAULT_REF });
    const hook = mrCommentsFinishHook({ store: h.store, gate: h.gate, log });
    await hook(top, [pushOutcome('done', 'a'.repeat(40))], { status: 'done-auto', notes: 'Thread d1: x' });
    assert.deepEqual(h.store.actions.forTask(top.handle), []);
    assert.equal(h.store.tasks.get(top.handle).status, 'new');
  });
});
