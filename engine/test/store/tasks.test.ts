import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  ClosedTaskError,
  FieldTooLongError,
  InvalidTaskInputError,
  NotAwaitingApprovalError,
  OpenTaskExistsError,
} from '../../src/store/errors.js';
import { restoreRoot } from '../support/temp-root.js';
import { testStore } from '../support/store.js';

const REF = 'metarouter/ion!4657';

describe('task rules', () => {
  afterEach(() => restoreRoot());

  it('collects facts from two cycles into one task', () => {
    const { store } = testStore();
    const a = store.tasks.recordFinding({
      job: 'pipelines',
      ref: REF,
      subject: 'failed unit tests',
      facts: 'Pipeline 1 failed: unit',
    });
    const b = store.tasks.recordFinding({
      job: 'pipelines',
      ref: REF,
      subject: 'failed unit tests',
      facts: 'Pipeline 2 failed: lint',
    });
    assert.equal(a.created, true);
    assert.equal(b.created, false);
    const open = store.tasks.listOpen('pipelines');
    assert.equal(open.length, 1);
    assert.equal(open[0]?.name, 'Pipelines ion!4657, failed unit tests');
    assert.match(open[0]?.notes ?? '', /Pipeline 1 failed: unit\n\nPipeline 2 failed: lint/);
  });

  it('opens a new task after the old one closes', () => {
    const { store } = testStore();
    const a = store.tasks.recordFinding({ job: 'reviews', ref: REF, subject: 's', facts: 'f' });
    store.tasks.close(a.task.handle, 'done-auto');
    const b = store.tasks.recordFinding({ job: 'reviews', ref: REF, subject: 's', facts: 'f' });
    assert.notEqual(a.task.handle, b.task.handle);
  });

  it('refuses a direct duplicate', () => {
    const { store } = testStore();
    store.tasks.create({ job: 'rebases', ref: REF, subject: 's', created_by: 'job' });
    assert.throws(
      () => store.tasks.create({ job: 'rebases', ref: REF, subject: 's', created_by: 'job' }),
      OpenTaskExistsError,
    );
  });

  it('never reopens a closed task', () => {
    const { store } = testStore();
    const t = store.tasks.create({ job: 'rebases', ref: REF, subject: 's', created_by: 'job' });
    store.tasks.close(t.handle, 'done');
    for (const fn of [
      () => store.tasks.escalate(t.handle, 'n'),
      () => store.tasks.requeue(t.handle),
      () => store.tasks.markInProgress(t.handle),
      () => store.tasks.appendNote(t.handle, 'n'),
      () => store.tasks.approve(t.handle),
      () => store.tasks.close(t.handle, 'done'),
      () => store.tasks.cancel(t.handle),
    ]) {
      assert.throws(fn, ClosedTaskError);
    }
  });

  it('holds agent tasks until approved', () => {
    const { store } = testStore();
    const t = store.tasks.create({ job: 'ad-hoc', ref: 'sc-1', subject: 's', created_by: 'agent' });
    assert.equal(t.approved, false);
    assert.equal(store.tasks.listNeedsMe().length, 1);
    assert.equal(store.tasks.listRunnable().length, 0);
    store.tasks.approve(t.handle);
    assert.equal(store.tasks.listNeedsMe().length, 0);
    assert.equal(store.tasks.listRunnable().length, 1);
    assert.throws(() => store.tasks.approve(t.handle), NotAwaitingApprovalError);
  });

  it('trims old notes with a marker', () => {
    const { store } = testStore();
    const t = store.tasks.create({
      job: 'rebases',
      ref: REF,
      subject: 's',
      created_by: 'job',
      notes: 'a'.repeat(31_000),
    });
    const after = store.tasks.appendNote(t.handle, 'newest ' + 'b'.repeat(2000));
    assert.ok(after.notes.length <= 32_000);
    assert.ok(after.notes.startsWith('[Earlier notes trimmed.]'));
    assert.ok(after.notes.includes('newest'));
  });

  it('lists only done-auto tasks in range, escaping search', () => {
    const { store, clock } = testStore();
    const a = store.tasks.create({ job: 'rebases', ref: 'g/r!1', subject: '50% done', created_by: 'job' });
    const b = store.tasks.create({ job: 'rebases', ref: 'g/r!2', subject: 'other', created_by: 'job' });
    store.tasks.close(a.handle, 'done-auto');
    store.tasks.close(b.handle, 'done');
    const q = { from: '2026-12-14T00:00:00.000Z', to: new Date(clock.now().getTime() + 1000).toISOString() };
    assert.equal(store.tasks.listHandled(q).length, 1);
    assert.equal(store.tasks.listHandled({ ...q, search: '50%' }).length, 1);
    assert.equal(store.tasks.listHandled({ ...q, search: '5_%' }).length, 0);
  });

  it('exposes no numeric ids', () => {
    const { store } = testStore();
    const p = store.tasks.create({ job: 'mr-comments', ref: 'g/r!1', subject: 's', created_by: 'job' });
    const c = store.tasks.create({
      job: 'mr-comments',
      ref: 'g/r!1',
      subject: 'c',
      parent: p.handle,
      created_by: 'job',
    });
    for (const rec of [p, c]) {
      const keys = Object.keys(JSON.parse(JSON.stringify(rec)) as object);
      assert.ok(!keys.includes('id') && !keys.includes('parent_id'));
    }
    assert.equal(c.parent_handle, p.handle);
  });

  it('replaces the prompt when a later finding brings one', () => {
    const { store } = testStore();
    store.tasks.recordFinding({ job: 'reviews', ref: REF, subject: 's', facts: 'f1', prompt: 'old' });
    const b = store.tasks.recordFinding({ job: 'reviews', ref: REF, subject: 's', facts: 'f2', prompt: 'new' });
    assert.equal(b.task.prompt, 'new');
  });

  it('opens separate tasks for different jobs on one ref', () => {
    const { store } = testStore();
    const a = store.tasks.recordFinding({ job: 'reviews', ref: REF, subject: 's', facts: 'f' });
    const b = store.tasks.recordFinding({ job: 'pipelines', ref: REF, subject: 's', facts: 'f' });
    assert.equal(b.created, true);
    assert.notEqual(a.task.handle, b.task.handle);
  });

  it('keeps an escalated task as one item when a finding arrives', () => {
    const { store } = testStore();
    const a = store.tasks.recordFinding({ job: 'reviews', ref: REF, subject: 's', facts: 'f1' });
    store.tasks.escalate(a.task.handle, 'question');
    const b = store.tasks.recordFinding({ job: 'reviews', ref: REF, subject: 's', facts: 'f2' });
    assert.equal(b.created, false);
    assert.equal(b.task.status, 'needs feedback');
    assert.equal(store.tasks.listNeedsMe().length, 1);
  });

  it('keeps one task and both notes when escalated twice', () => {
    const { store } = testStore();
    const t = store.tasks.create({ job: 'rebases', ref: REF, subject: 's', created_by: 'job' });
    store.tasks.escalate(t.handle, 'first question');
    const after = store.tasks.escalate(t.handle, 'second question');
    assert.equal(after.status, 'needs feedback');
    assert.match(after.notes, /first question\n\nsecond question/);
    assert.equal(store.tasks.listNeedsMe().length, 1);
  });

  it('runs tasks from Mike and jobs at once', () => {
    const { store } = testStore();
    const a = store.tasks.create({ job: 'rebases', ref: 'g/r!1', subject: 's', created_by: 'mike' });
    const b = store.tasks.create({ job: 'rebases', ref: 'g/r!2', subject: 's', created_by: 'job' });
    assert.equal(a.approved && b.approved, true);
    assert.deepEqual(
      store.tasks.listRunnable().map((t) => t.handle),
      [a.handle, b.handle],
    );
    assert.equal(store.tasks.listNeedsMe().length, 0);
  });

  it('stores and returns run_host, defaulting to null and leaving findings unset', () => {
    const { store } = testStore();
    const plain = store.tasks.create({ job: 'ad-hoc', ref: 'adhoc-1', subject: 's', created_by: 'mike' });
    const mac = store.tasks.create({
      job: 'ad-hoc',
      ref: 'adhoc-2',
      subject: 's',
      created_by: 'mike',
      run_host: 'mac',
    });
    const bart = store.tasks.create({
      job: 'ad-hoc',
      ref: 'adhoc-3',
      subject: 's',
      created_by: 'mike',
      run_host: 'bartleby',
    });
    assert.equal(plain.run_host, null);
    assert.equal(store.tasks.get(mac.handle).run_host, 'mac');
    assert.equal(store.tasks.get(bart.handle).run_host, 'bartleby');
    const finding = store.tasks.recordFinding({ job: 'reviews', ref: REF, subject: 's', facts: 'f' });
    assert.equal(finding.task.run_host, null);
    store.tasks.appendNote(bart.handle, 'n');
    store.tasks.escalate(bart.handle, 'n');
    assert.equal(store.tasks.get(bart.handle).run_host, 'bartleby');
  });

  it('refuses a run_host outside mac and bartleby', () => {
    const { store } = testStore();
    assert.throws(
      () =>
        store.tasks.create({
          job: 'ad-hoc',
          ref: 'adhoc-9',
          subject: 's',
          created_by: 'mike',
          run_host: 'cloud' as never,
        }),
      /CHECK constraint/,
    );
  });

  it('refuses to approve a job task', () => {
    const { store } = testStore();
    const t = store.tasks.create({ job: 'rebases', ref: REF, subject: 's', created_by: 'job' });
    assert.throws(() => store.tasks.approve(t.handle), NotAwaitingApprovalError);
  });

  it('refuses an agent task that starts in needs feedback', () => {
    const { store } = testStore();
    assert.throws(
      () =>
        store.tasks.create({
          job: 'ad-hoc',
          ref: 'sc-1',
          subject: 's',
          created_by: 'agent',
          status: 'needs feedback',
        }),
      InvalidTaskInputError,
    );
  });

  it('lists handled tasks newest first and only inside the range', () => {
    const { store, clock } = testStore();
    const mk = (i: number) => store.tasks.create({ job: 'rebases', ref: `g/r!${i}`, subject: 's', created_by: 'job' });
    const early = mk(1);
    store.tasks.close(early.handle, 'done-auto');
    clock.advance(60_000);
    const from = clock.now().toISOString();
    const a = mk(2);
    const b = mk(3);
    const c = mk(4);
    store.tasks.close(a.handle, 'done-auto');
    store.tasks.close(b.handle, 'done-auto');
    store.tasks.cancel(c.handle);
    clock.advance(60_000);
    const to = clock.now().toISOString();
    const got = store.tasks.listHandled({ from, to }).map((t) => t.handle);
    assert.deepEqual(got, [b.handle, a.handle]);
    assert.equal(store.tasks.listHandled({ from, to, search: 'ION' }).length, 0);
    const named = store.tasks.recordFinding({ job: 'pipelines', ref: REF, subject: 's', facts: 'f' });
    store.tasks.close(named.task.handle, 'done-auto');
    const to2 = new Date(clock.now().getTime() + 1000).toISOString();
    assert.equal(store.tasks.listHandled({ from, to: to2, search: 'ION' }).length, 1);
  });

  it('keeps the newest note whole when it fits but leaves no room for the marker', () => {
    const { store } = testStore();
    const t = store.tasks.create({
      job: 'rebases',
      ref: REF,
      subject: 's',
      created_by: 'job',
      notes: 'a'.repeat(1000),
    });
    const newest = 'n'.repeat(31_990);
    const after = store.tasks.appendNote(t.handle, newest);
    assert.ok(after.notes.length <= 32_000);
    assert.ok(after.notes.endsWith(newest));
    assert.ok(!after.notes.includes('a'));
    assert.equal(store.tasks.get(t.handle).notes, after.notes);
  });

  it('rejects a built name over 200 characters', () => {
    const { store } = testStore();
    assert.throws(
      () =>
        store.tasks.create({
          job: 'rebases',
          ref: `g/${'r'.repeat(150)}!1`,
          subject: 'x'.repeat(80),
          created_by: 'job',
        }),
      FieldTooLongError,
    );
    assert.equal(store.tasks.listOpen().length, 0);
  });

  it('accepts a built name of exactly 200 characters', () => {
    const { store } = testStore();
    const ref = `g/${'r'.repeat(109)}!1`;
    const t = store.tasks.create({ job: 'rebases', ref, subject: 'x'.repeat(80), created_by: 'job' });
    assert.equal(Array.from(t.name).length, 200);
  });
});
