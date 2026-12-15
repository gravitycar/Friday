import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import Database from 'better-sqlite3';
import { InvalidTaskInputError } from '../../src/store/errors.js';
import { restoreRoot } from '../support/temp-root.js';
import { testStore } from '../support/store.js';

function setup() {
  const ctx = testStore();
  const task = ctx.store.tasks.create({ job: 'pipelines', ref: 'g/r!1', subject: 's', created_by: 'job' });
  return { ...ctx, task };
}

describe('action log, markers and engine state', () => {
  afterEach(() => restoreRoot());

  it('records actions in order and needs a reason for a refusal', () => {
    const { store, task } = setup();
    const base = { task: task.handle, action: 'retry_job', target: 'job-1' } as const;
    store.actions.record({ ...base, result: 'done' });
    store.actions.record({ ...base, result: 'would' });
    store.actions.record({ ...base, result: 'refused', reason: 'over limit' });
    assert.deepEqual(
      store.actions.forTask(task.handle).map((a) => a.result),
      ['done', 'would', 'refused'],
    );
    assert.throws(() => store.actions.record({ ...base, result: 'refused' }), InvalidTaskInputError);
  });

  it('keeps the detail text of an action', () => {
    const { store, task } = setup();
    store.actions.record({ task: task.handle, action: 'retry_job', target: 't', result: 'would', detail: 'text' });
    assert.equal(store.actions.forTask(task.handle)[0]?.detail, 'text');
  });

  it('does not count dry runs and separates scopes', () => {
    const { store, task } = setup();
    const base = { task: task.handle, action: 'retry_job', target: 'job-1' } as const;
    store.actions.record({ ...base, result: 'would', scope: 'sha1' });
    store.actions.record({ ...base, result: 'would', scope: 'sha1' });
    store.actions.record({ ...base, result: 'done', scope: 'sha1' });
    store.actions.record({ ...base, result: 'done', scope: 'sha2' });
    assert.equal(store.actions.count({ job: 'pipelines', action: 'retry_job', scope: 'sha1' }), 1);
    assert.equal(store.actions.count({ job: 'pipelines', action: 'retry_job' }), 2);
    assert.equal(store.actions.count({ job: 'pipelines', action: 'retry_job', result: 'would' }), 2);
  });

  it('rejects an action name outside the allowed set', () => {
    const { store, file, task } = setup();
    store.close();
    const db = new Database(file);
    assert.throws(
      () =>
        db
          .prepare(
            "INSERT INTO actions (task_id, job, action, target, result, at) VALUES (1, 'pipelines', 'merge_mr', 't', 'done', 'x')",
          )
          .run(),
      /CHECK constraint/,
    );
    assert.ok(task);
    db.close();
  });

  it('tracks handled markers', () => {
    const { store } = setup();
    assert.equal(store.handled.isHandled('reviews', 'g/r!1'), false);
    store.handled.mark('reviews', 'g/r!1', 'sha1');
    assert.equal(store.handled.get('reviews', 'g/r!1')?.value, 'sha1');
    store.handled.clear('reviews', 'g/r!1');
    assert.equal(store.handled.isHandled('reviews', 'g/r!1'), false);
  });

  it('lists markers by key prefix without treating the prefix as a pattern', () => {
    const { store } = setup();
    store.handled.mark('ad-hoc', 'bartleby-clone:tk_a', '/w/tk_a');
    store.handled.mark('reviews', 'bartleby-clone:tk_b', null);
    store.handled.mark('ad-hoc', 'bartleby-wait:tk_a', 'now');
    store.handled.mark('ad-hoc', 'bartlebyXclone:tk_c', 'x');
    const found = store.handled.withPrefix('bartleby-clone:');
    assert.deepEqual(found.map((m) => [m.job, m.key, m.value]).sort(), [
      ['ad-hoc', 'bartleby-clone:tk_a', '/w/tk_a'],
      ['reviews', 'bartleby-clone:tk_b', null],
    ]);
    assert.deepEqual(store.handled.withPrefix('%'), []);
    assert.deepEqual(store.handled.withPrefix('bartleby_clone:'), []);
  });

  it('keeps engine state across a restart and validates the pause time', () => {
    const { store, reopen } = setup();
    store.engine.setControl('stopped');
    store.engine.setUsagePause('2026-12-14T20:00:00.000Z');
    assert.throws(() => store.engine.setUsagePause('soon'), InvalidTaskInputError);
    store.close();
    const again = reopen();
    const s = again.engine.get();
    assert.equal(s.control, 'stopped');
    assert.equal(s.usage_paused_until, '2026-12-14T20:00:00.000Z');
    again.close();
  });
});
