import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  NotApprovedError,
  RunAlreadyEndedError,
  RunAlreadyOpenError,
  RunNotFoundError,
} from '../../src/store/errors.js';
import { restoreRoot } from '../support/temp-root.js';
import { testStore } from '../support/store.js';

const RUN = { host: 'mac', folder: '/tmp/work', job_commit: 'abcdef1', job_folder_dirty: false } as const;

function setup() {
  const ctx = testStore();
  const task = ctx.store.tasks.create({ job: 'rebases', ref: 'g/r!1', subject: 's', created_by: 'mike' });
  return { ...ctx, task };
}

describe('run log', () => {
  afterEach(() => restoreRoot());

  it('starts a run and marks the task in progress', () => {
    const { store, task } = setup();
    const run = store.runs.start({ task: task.handle, ...RUN });
    assert.equal(run.ended_at, null);
    assert.equal(store.tasks.get(task.handle).status, 'in progress');
    assert.throws(() => store.runs.start({ task: task.handle, ...RUN }), RunAlreadyOpenError);
  });

  it('refuses to run an unapproved task', () => {
    const { store } = setup();
    const t = store.tasks.create({ job: 'ad-hoc', ref: 'sc-1', subject: 's', created_by: 'agent' });
    assert.throws(() => store.runs.start({ task: t.handle, ...RUN }), NotApprovedError);
  });

  it('rolls run costs up onto the task, even after cancel', () => {
    const { store, task } = setup();
    const r1 = store.runs.start({ task: task.handle, ...RUN });
    store.runs.end(r1.id, { outcome: 'reported', cost_usd: 0.84 });
    const r2 = store.runs.start({ task: task.handle, ...RUN });
    store.runs.end(r2.id, { outcome: 'reported', cost_usd: 1.16 });
    assert.ok(Math.abs(store.tasks.get(task.handle).cost_usd - 2) < 1e-9);
    const r3 = store.runs.start({ task: task.handle, ...RUN });
    store.tasks.cancel(task.handle);
    store.runs.end(r3.id, { outcome: 'stopped', cost_usd: 0.5 });
    const t = store.tasks.get(task.handle);
    assert.equal(t.status, 'cancelled');
    assert.ok(Math.abs(t.cost_usd - 2.5) < 1e-9);
    assert.throws(() => store.runs.end(r3.id, { outcome: 'stopped' }), RunAlreadyEndedError);
  });

  it('keeps cost unchanged for a run with no cost and returns the last run', () => {
    const { store, task } = setup();
    const r = store.runs.start({ task: task.handle, ...RUN });
    store.runs.setSession(r.id, 'sess-1');
    store.runs.end(r.id, { outcome: 'no_report' });
    assert.equal(store.tasks.get(task.handle).cost_usd, 0);
    assert.equal(store.runs.last(task.handle)?.session_id, 'sess-1');
  });

  it('records the job version as given', () => {
    const { store, task } = setup();
    const run = store.runs.start({ task: task.handle, ...RUN, job_commit: '1234567', job_folder_dirty: true });
    assert.equal(run.job_commit, '1234567');
    assert.equal(run.job_folder_dirty, true);
    assert.equal(run.host, 'mac');
    assert.equal(run.folder, '/tmp/work');
  });

  it('marks open runs interrupted after a restart', () => {
    const { store, task, reopen } = setup();
    store.runs.start({ task: task.handle, ...RUN });
    store.close();
    const again = reopen();
    const marked = again.runs.markInterrupted();
    assert.equal(marked.length, 1);
    assert.equal(marked[0]?.outcome, 'interrupted');
    assert.equal(again.tasks.get(task.handle).status, 'in progress');
    again.close();
  });

  it('stores the run key at start and the process id when it is set, and returns both when interrupted', () => {
    const { store, task, reopen } = setup();
    const run = store.runs.start({ task: task.handle, ...RUN, run_key: 'tk_x-20261215-abcd' });
    assert.equal(run.run_key, 'tk_x-20261215-abcd');
    assert.equal(run.pid, null);
    assert.equal(store.runs.setProcess(run.id, 4242).pid, 4242);
    store.close();
    const again = reopen();
    const [marked] = again.runs.markInterrupted();
    assert.equal(marked?.run_key, 'tk_x-20261215-abcd');
    assert.equal(marked?.pid, 4242);
    again.close();
  });

  it('keeps run_key and pid null when none is given', () => {
    const { store, task } = setup();
    const run = store.runs.start({ task: task.handle, ...RUN });
    assert.equal(run.run_key, null);
    assert.equal(run.pid, null);
  });

  it('rejects a process id for a run that does not exist', () => {
    const { store } = setup();
    assert.throws(() => store.runs.setProcess(999, 1), RunNotFoundError);
  });
});
