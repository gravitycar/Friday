import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { ClosedTaskError, ParentHasOpenChildrenError } from '../../src/store/errors.js';
import { restoreRoot } from '../support/temp-root.js';
import { testStore } from '../support/store.js';

function setup() {
  const ctx = testStore();
  const { tasks } = ctx.store;
  const parent = tasks.create({ job: 'mr-comments', ref: 'g/r!1', subject: 'p', created_by: 'job' });
  const mk = (s: string, parentHandle = parent.handle) =>
    tasks.create({ job: 'mr-comments', ref: 'g/r!1', subject: s, parent: parentHandle, created_by: 'job' });
  return { ...ctx, tasks, parent, mk };
}

describe('task tree', () => {
  afterEach(() => restoreRoot());

  it('closes the parent done-auto when every child is done-auto', () => {
    const { tasks, parent, mk } = setup();
    const a = mk('a');
    const b = mk('b');
    tasks.close(a.handle, 'done-auto');
    assert.equal(tasks.get(parent.handle).status, 'new');
    const r = tasks.close(b.handle, 'done-auto');
    const p = tasks.get(parent.handle);
    assert.equal(p.status, 'done-auto');
    assert.ok(p.closed_at);
    assert.match(p.notes, /All child tasks closed\./);
    assert.deepEqual(
      r.changes.map((c) => c.task.handle),
      [b.handle, parent.handle],
    );
  });

  it('closes the parent done when any child is not done-auto', () => {
    const { tasks, parent, mk } = setup();
    const a = mk('a');
    const b = mk('b');
    tasks.close(a.handle, 'done-auto');
    tasks.cancel(b.handle);
    assert.equal(tasks.get(parent.handle).status, 'done');
  });

  it('refuses to close a parent with open children', () => {
    const { tasks, parent, mk } = setup();
    mk('a');
    assert.throws(() => tasks.close(parent.handle, 'done'), ParentHasOpenChildrenError);
    assert.equal(tasks.get(parent.handle).status, 'new');
  });

  it('waits for children when asked', () => {
    const { tasks, parent, mk } = setup();
    const a = mk('a');
    const r = tasks.close(parent.handle, 'done-auto', { whenChildrenOpen: 'wait' });
    assert.equal(r.waiting, true);
    assert.equal(tasks.get(parent.handle).status, 'in progress');
    tasks.close(a.handle, 'done-auto');
    assert.equal(tasks.get(parent.handle).status, 'done-auto');
  });

  it('keeps an escalated parent open', () => {
    const { tasks, parent, mk } = setup();
    const a = mk('a');
    tasks.escalate(parent.handle, 'question');
    tasks.close(a.handle, 'done-auto');
    const p = tasks.get(parent.handle);
    assert.equal(p.status, 'needs feedback');
    assert.match(p.notes, /All child tasks closed\./);
  });

  it('closes a chain bottom-up', () => {
    const { tasks, parent, mk } = setup();
    const child = mk('c');
    const leaf = mk('l', child.handle);
    tasks.close(leaf.handle, 'done-auto');
    assert.equal(tasks.get(child.handle).status, 'done-auto');
    assert.equal(tasks.get(parent.handle).status, 'done-auto');
  });

  it('cancels open descendants and leaves closed ones', () => {
    const { tasks, parent, mk } = setup();
    const open = mk('open');
    const closed = mk('closed');
    const grand = mk('grand', open.handle);
    tasks.close(closed.handle, 'done-auto');
    const r = tasks.cancel(parent.handle, 'no longer needed');
    assert.equal(tasks.get(open.handle).status, 'cancelled');
    assert.equal(tasks.get(grand.handle).status, 'cancelled');
    assert.equal(tasks.get(closed.handle).status, 'done-auto');
    assert.equal(tasks.get(parent.handle).status, 'cancelled');
    assert.deepEqual(
      r.changes.map((c) => c.task.handle),
      [grand.handle, open.handle, parent.handle],
    );
  });

  it('refuses a child of a closed parent', () => {
    const { tasks, parent, mk } = setup();
    tasks.close(parent.handle, 'done');
    assert.throws(() => mk('late'), ClosedTaskError);
  });
});
