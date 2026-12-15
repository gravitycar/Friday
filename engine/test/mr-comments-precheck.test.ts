import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { jobDefinition } from '../src/jobs/registry.js';
import { THREADS_SUBJECT, mrCommentsPrecheck } from '../src/jobs/mr-comments/precheck.js';
import { MAX_THREADS_PER_TASK, threadMarkerKey } from '../src/jobs/mr-comments/threads.js';
import { createFixChild } from '../src/jobs/mr-comments/fix-child.js';
import { promptValues } from '../src/runs/prompt.js';
import { applyFindings } from '../src/scheduler/findings.js';
import type { PrecheckResult } from '../src/scheduler/types.js';
import {
  ANA,
  ION_REPO,
  MIKE,
  ROOST_REPO,
  TESTS_PROJECT,
  TESTS_REPO,
  commentsCtx,
  commentsGitLab,
  fridayBody,
  note,
  sortParent,
  thread,
  type CommentsMr,
} from './support/mr-comments.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

const REF = 'metarouter/ion!5';
const waiting = (id: string, noteId: number, body = 'Please fix this.') => thread(id, [note(noteId, ANA, body)]);

function rig(mrs: CommentsMr[], opts: { repos?: Parameters<typeof commentsCtx>[0]['repos'] } = {}) {
  const g = commentsGitLab(mrs);
  const c = commentsCtx({ fake: g.fake, ...(opts.repos === undefined ? {} : { repos: opts.repos }) });
  const run = async (): Promise<PrecheckResult> => mrCommentsPrecheck(c.ctx);
  const cycle = async () => {
    const result = await run();
    const applied = applyFindings(c.store, c.job, c.ctx.repos, result.findings);
    await result.after?.(applied.recorded, c.ctx);
    return { result, applied };
  };
  return { ...g, ...c, run, cycle };
}

describe('mrCommentsPrecheck findings', () => {
  it('opens one finding per merge request holding all waiting threads', async () => {
    const r = rig([
      {
        iid: 5,
        discussions: [
          waiting('aa', 101),
          waiting('bb', 102),
          thread('cc', [note(103, ANA, 'done thing')], { resolved: true }),
        ],
      },
    ]);
    const { findings } = await r.run();
    assert.equal(findings.length, 1);
    const f = findings[0];
    assert.ok(f);
    assert.equal(f.ref, REF);
    assert.equal(f.subject, THREADS_SUBJECT);
    assert.equal(f.values['thread_ids'], 'aa,bb');
    assert.equal(f.values['role'], 'sort');
    assert.equal(f.values['fix_plan'], 'none');
    assert.equal(f.values['source_branch'], 'branch-5');
    assert.equal(f.values['target_branch'], 'master');
    assert.match(f.values['threads'] ?? '', /Thread aa /);
    assert.match(f.facts, /2 thread\(s\) wait on Friday: ana on src\/audit\.ts:12; ana on src\/audit\.ts:12\./);
  });

  it('counts a draft merge request', async () => {
    const r = rig([{ iid: 5, draft: true, discussions: [waiting('aa', 101)] }]);
    assert.equal((await r.run()).findings.length, 1);
  });

  it('opens nothing when every thread is resolved or answered', async () => {
    const r = rig([
      {
        iid: 5,
        discussions: [
          thread('aa', [note(101, ANA, 'x')], { resolved: true }),
          thread('bb', [note(102, ANA, 'x'), note(103, MIKE, fridayBody('answer'))]),
        ],
      },
    ]);
    assert.deepEqual((await r.run()).findings, []);
  });

  it('fills exactly the placeholders the registry lists', async () => {
    const r = rig([{ iid: 5, discussions: [waiting('aa', 101)] }]);
    const f = (await r.run()).findings[0];
    assert.ok(f);
    const own = jobDefinition('mr-comments')
      .placeholders.map((p) => p.name)
      .sort();
    assert.deepEqual(Object.keys(f.values).sort(), own);
  });

  it('scans a test-only project for friday-test threads by Mike but not ion', async () => {
    const thr = (id: string) => thread(id, [note(201, MIKE, '[friday-test] please rename x')]);
    const r = rig(
      [
        { project: TESTS_PROJECT, iid: 3, discussions: [thr('aa')] },
        { iid: 5, discussions: [thr('bb')] },
      ],
      { repos: [ION_REPO, TESTS_REPO] },
    );
    const { findings } = await r.run();
    assert.deepEqual(
      findings.map((f) => f.ref),
      [`${TESTS_PROJECT}!3`],
    );
  });

  it('skips a merge request whose task is in progress and does not close it', async () => {
    const r = rig([{ iid: 5, discussions: [waiting('aa', 101)] }]);
    const t = r.store.tasks.create({ job: 'mr-comments', ref: REF, subject: 'review threads', created_by: 'job' });
    r.store.tasks.markInProgress(t.handle);
    assert.deepEqual((await r.run()).findings, []);
    assert.equal(r.store.tasks.get(t.handle).status, 'in progress');
  });

  it('does not offer a thread already handed to a task with no newer reviewer note', async () => {
    const r = rig([{ iid: 5, discussions: [waiting('aa', 101), waiting('bb', 102)] }]);
    r.store.handled.mark('mr-comments', threadMarkerKey(REF, 'aa'), '101 tk_old');
    const { findings } = await r.run();
    assert.equal(findings[0]?.values['thread_ids'], 'bb');
  });

  it('offers a handed-out thread again when the reviewer wrote a newer note', async () => {
    const r = rig([{ iid: 5, discussions: [thread('aa', [note(101, ANA, 'x'), note(104, ANA, 'again')])] }]);
    r.store.handled.mark('mr-comments', threadMarkerKey(REF, 'aa'), '101 tk_old');
    assert.equal((await r.run()).findings[0]?.values['thread_ids'], 'aa');
  });

  it('rebuilds the open new task with all its threads when another thread arrives', async () => {
    const r = rig([{ iid: 5, discussions: [waiting('aa', 101)] }]);
    await r.cycle();
    const task = r.store.tasks.openFor('mr-comments', REF);
    assert.ok(task);
    r.state.mrs[0]?.discussions.push(waiting('bb', 102));
    const { findings } = await r.run();
    assert.equal(findings[0]?.values['thread_ids'], 'aa,bb');
  });

  it('prefixes the seen value with the handle while an escalated task is open', async () => {
    const r = rig([{ iid: 5, discussions: [waiting('aa', 101)] }]);
    const t = r.store.tasks.create({ job: 'mr-comments', ref: REF, subject: 'review threads', created_by: 'job' });
    r.store.tasks.markInProgress(t.handle);
    r.store.tasks.escalate(t.handle, 'needs Mike');
    const f = (await r.run()).findings[0];
    assert.equal(f?.seen.value, `${t.handle}|aa:101`);
  });

  it('caps a task at 30 threads, taking the oldest by note id', async () => {
    const all = Array.from({ length: 35 }, (_, i) => waiting(`a${String(i).padStart(2, '0')}`, 500 - i));
    const r = rig([{ iid: 5, discussions: all }]);
    const f = (await r.run()).findings[0];
    assert.ok(f);
    const ids = (f.values['thread_ids'] ?? '').split(',');
    assert.equal(ids.length, MAX_THREADS_PER_TASK);
    const expected = all
      .slice()
      .sort((a, b) => (a.notes[0]?.id ?? 0) - (b.notes[0]?.id ?? 0))
      .slice(0, 30)
      .map((t) => t.id);
    assert.deepEqual(ids, expected);
  });

  it('leaves the threads beyond the cap unmarked for a later task', async () => {
    const all = Array.from({ length: 32 }, (_, i) => waiting(`a${String(i).padStart(2, '0')}`, 100 + i));
    const r = rig([{ iid: 5, discussions: all }]);
    await r.cycle();
    assert.equal(
      r.store.handled.get('mr-comments', threadMarkerKey(REF, 'a00'))?.value,
      `100 ${r.store.tasks.openFor('mr-comments', REF)?.handle}`,
    );
    assert.equal(r.store.handled.get('mr-comments', threadMarkerKey(REF, 'a31')) ?? null, null);
  });
});

describe('mrCommentsPrecheck stale tasks', () => {
  it('closes a new task whose merge request is no longer open', async () => {
    const r = rig([{ iid: 5, discussions: [] }]);
    const t = r.store.tasks.create({
      job: 'mr-comments',
      ref: 'metarouter/ion!6',
      subject: 'review threads',
      created_by: 'job',
    });
    await r.run();
    const after = r.store.tasks.get(t.handle);
    assert.equal(after.status, 'done-auto');
    assert.match(after.notes, /no longer open/);
  });

  it('closes a new task when nothing waits on Friday any more', async () => {
    const r = rig([{ iid: 5, discussions: [thread('aa', [note(101, ANA, 'x')], { resolved: true })] }]);
    const t = r.store.tasks.create({ job: 'mr-comments', ref: REF, subject: 'review threads', created_by: 'job' });
    await r.run();
    const after = r.store.tasks.get(t.handle);
    assert.equal(after.status, 'done-auto');
    assert.match(after.notes, /No thread on this merge request waits on Friday/);
  });

  it('never closes an escalated task', async () => {
    const r = rig([{ iid: 5, discussions: [] }]);
    const t = r.store.tasks.create({ job: 'mr-comments', ref: REF, subject: 'review threads', created_by: 'job' });
    r.store.tasks.markInProgress(t.handle);
    r.store.tasks.escalate(t.handle, 'needs Mike');
    await r.run();
    assert.equal(r.store.tasks.get(t.handle).status, 'needs feedback');
  });

  it('leaves an escalated parent alone while its fix task is open, then offers the new thread', async () => {
    const r = rig([{ iid: 5, discussions: [waiting('n1', 301)] }]);
    const parent = sortParent(r.store, ['d1', 'f1'], { ref: REF });
    r.store.tasks.markInProgress(parent.handle);
    const child = createFixChild(r.store, parent, { summary: 'fix', threads: [{ thread: 'f1', plan: 'Change it.' }] });
    r.store.tasks.escalate(parent.handle, 'd1 needs Mike');
    const before = r.store.tasks.get(parent.handle).prompt;
    const { result } = await r.cycle();
    assert.equal(result.findings.length, 0);
    assert.equal(r.store.tasks.get(parent.handle).prompt, before);
    r.store.tasks.close(child.handle, 'done-auto', { note: 'done' });
    const next = await r.run();
    assert.equal(next.findings.length, 1);
    assert.equal(next.findings[0]?.values['thread_ids'], 'n1');
  });

  it('keeps a new task for a project that was not scanned', async () => {
    const r = rig([], { repos: [ION_REPO] });
    const t = r.store.tasks.create({
      job: 'mr-comments',
      ref: 'metarouter/roost!2',
      subject: 'review threads',
      created_by: 'job',
    });
    await r.run();
    assert.equal(r.store.tasks.get(t.handle).status, 'new');
  });

  it('closes nothing when GitLab fails part-way', async () => {
    const r = rig([{ iid: 5, discussions: [] }], { repos: [ION_REPO, ROOST_REPO] });
    const t = r.store.tasks.create({ job: 'mr-comments', ref: REF, subject: 'review threads', created_by: 'job' });
    r.state.failProject = ROOST_REPO.project;
    await assert.rejects(r.run());
    assert.equal(r.store.tasks.get(t.handle).status, 'new');
  });

  it('throws on an aborted signal before any GitLab call', async () => {
    const g = commentsGitLab([{ iid: 5, discussions: [waiting('aa', 101)] }]);
    const ac = new AbortController();
    ac.abort();
    const c = commentsCtx({ fake: g.fake, signal: ac.signal });
    await assert.rejects(mrCommentsPrecheck(c.ctx));
    assert.equal(g.fake.calls.length, 0);
  });
});

describe('mrCommentsPrecheck through applyFindings', () => {
  it('opens one task and reports the same threads unchanged the second time', async () => {
    const r = rig([{ iid: 5, title: 'Add audit log', discussions: [waiting('aa', 101), waiting('bb', 102)] }]);
    const first = await r.cycle();
    assert.equal(first.applied.recorded.length, 1);
    assert.equal(first.applied.recorded[0]?.task.name, 'MR Comments ion!5, review threads');
    const second = await r.cycle();
    assert.equal(second.applied.recorded.length, 0);
    assert.equal(second.applied.unchanged, 1);
  });

  it('writes a marker of note id and task handle for every taken thread', async () => {
    const r = rig([{ iid: 5, discussions: [waiting('aa', 101), waiting('bb', 102)] }]);
    const { applied } = await r.cycle();
    const handle = applied.recorded[0]?.task.handle;
    assert.ok(handle);
    assert.equal(r.store.handled.get('mr-comments', threadMarkerKey(REF, 'aa'))?.value, `101 ${handle}`);
    assert.equal(r.store.handled.get('mr-comments', threadMarkerKey(REF, 'bb'))?.value, `102 ${handle}`);
  });

  it('appends to an escalated task without marking, then opens a new task once Mike closes it', async () => {
    const r = rig([{ iid: 5, discussions: [waiting('aa', 101)] }]);
    const first = await r.cycle();
    const handle = first.applied.recorded[0]?.task.handle;
    assert.ok(handle);
    r.store.tasks.markInProgress(handle);
    r.store.tasks.escalate(handle, 'disapproval on aa');
    r.state.mrs[0]?.discussions.push(waiting('bb', 102));
    const second = await r.cycle();
    assert.equal(second.applied.recorded.length, 1);
    assert.equal(second.applied.recorded[0]?.task.handle, handle);
    assert.equal(r.store.handled.get('mr-comments', threadMarkerKey(REF, 'bb')) ?? null, null);
    assert.equal(r.store.tasks.get(handle).status, 'needs feedback');

    r.store.tasks.close(handle, 'done');
    const third = await r.cycle();
    assert.equal(third.applied.recorded.length, 1);
    assert.notEqual(third.applied.recorded[0]?.task.handle, handle);
    assert.equal(third.applied.recorded[0]?.created, true);
  });

  it('replaces the prompt of a new task with both threads', async () => {
    const r = rig([{ iid: 5, discussions: [waiting('aa', 101)] }]);
    const first = await r.cycle();
    const handle = first.applied.recorded[0]?.task.handle;
    assert.ok(handle);
    r.state.mrs[0]?.discussions.push(waiting('bb', 102));
    await r.cycle();
    assert.equal(promptValues(r.store.tasks.get(handle))['thread_ids'], 'aa,bb');
  });
});
