import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { ActionHandler } from '../src/actions/types.js';
import { rebasesChecks } from '../src/jobs/rebases/checks.js';
import { DEFAULT_REF, testGate } from './support/gate.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

const forcePushStub: ActionHandler = {
  action: 'force_push_branch',
  parse: (raw) => ({ action: 'force_push_branch', ref: String(raw['ref']) }),
  target: () => 'metarouter/ion:s',
  prepare: () =>
    Promise.resolve({ target: 'metarouter/ion:s', scope: null, detail: null, perform: () => Promise.resolve(null) }),
};

function rig() {
  const h = testGate({ checks: { rebases: rebasesChecks }, handlers: { force_push_branch: forcePushStub } });
  const top = h.task('rebases', DEFAULT_REF);
  const child = h.store.tasks.create({
    job: 'rebases',
    ref: DEFAULT_REF,
    subject: 'child',
    parent: top.handle,
    created_by: 'job',
    run_host: 'bartleby',
  });
  h.store.tasks.markInProgress(child.handle);
  const run = h.store.runs.start({
    task: child.handle,
    host: 'bartleby',
    folder: '/tmp/x',
    job_commit: 'abcdef1',
    job_folder_dirty: false,
  });
  return { h, top, child: { handle: child.handle, runId: run.id } };
}

const rebase = { action: 'rebase_mr' as const, ref: DEFAULT_REF };
const push = { action: 'force_push_branch' as const, ref: DEFAULT_REF, branch: 's', commit: 'a'.repeat(40) };

describe('rebases gate checks', () => {
  it('lets the engine rebase a top-level task', async () => {
    const { h, top } = rig();
    const out = await h.gate.request({ task: top.handle, runId: null, origin: 'engine' }, rebase);
    assert.equal(out.result, 'done');
    assert.equal(h.fake.writes().length, 1);
  });

  it('refuses rebase_mr from an agent', async () => {
    const { h, top } = rig();
    const out = await h.gate.request({ task: top.handle, runId: top.runId, origin: 'agent' }, rebase);
    assert.equal(out.result, 'refused');
    assert.match(out.reason ?? '', /starts GitLab rebases itself/);
    assert.equal(h.fake.writes().length, 0);
  });

  it('refuses rebase_mr from a conflict child outbox', async () => {
    const { h, child } = rig();
    const out = await h.gate.request({ task: child.handle, runId: child.runId, origin: 'outbox' }, rebase);
    assert.equal(out.result, 'refused');
    assert.match(out.reason ?? '', /starts GitLab rebases itself/);
    assert.equal(h.fake.writes().length, 0);
  });

  it('refuses rebase_mr on a child even from the engine', async () => {
    const { h, child } = rig();
    const out = await h.gate.request({ task: child.handle, runId: null, origin: 'engine' }, rebase);
    assert.equal(out.result, 'refused');
    assert.match(out.reason ?? '', /only for the rebase task itself/);
    assert.equal(h.fake.writes().length, 0);
  });

  it('refuses force_push_branch from a top-level task', async () => {
    const { h, top } = rig();
    const out = await h.gate.request({ task: top.handle, runId: top.runId, origin: 'outbox' }, push);
    assert.equal(out.result, 'refused');
    assert.match(out.reason ?? '', /only for the conflict task/);
  });

  it('lets a conflict child ask for force_push_branch', async () => {
    const { h, child } = rig();
    const out = await h.gate.request({ task: child.handle, runId: child.runId, origin: 'outbox' }, push);
    assert.equal(out.result, 'done');
  });

  it('records each refusal as a refused row', async () => {
    const { h, top } = rig();
    await h.gate.request({ task: top.handle, runId: top.runId, origin: 'agent' }, rebase);
    assert.deepEqual(
      h.store.actions.forTask(top.handle).map((a) => `${a.action}:${a.result}`),
      ['rebase_mr:refused'],
    );
  });

  it('does not apply to other jobs: a pipelines task is not held to the rebases rules', async () => {
    const h = testGate({ checks: { rebases: rebasesChecks } });
    const t = h.task('pipelines', DEFAULT_REF);
    const out = await h.gate.request({ task: t.handle, runId: t.runId, origin: 'agent' }, rebase);
    assert.equal(out.result, 'refused');
    assert.doesNotMatch(out.reason ?? '', /starts GitLab rebases itself/);
  });
});
