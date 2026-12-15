import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { McpFixRequest } from '../src/api/contract.js';
import { createFixChild } from '../src/jobs/mr-comments/fix-child.js';
import { promptValues } from '../src/runs/prompt.js';
import { refusal } from './support/api.js';
import { testMcp, type McpRig } from './support/mcp.js';
import { sortParent } from './support/mr-comments.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

async function withRig(fn: (rig: McpRig) => Promise<void>): Promise<void> {
  const rig = await testMcp({
    fixRequests: (store) => ({ 'mr-comments': (task, fix) => createFixChild(store, task, fix) }),
  });
  try {
    await fn(rig);
  } finally {
    await rig.close();
  }
}

async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(cond(), 'condition was not reached in time');
}

const FIX: McpFixRequest = {
  summary: 'null check',
  threads: [{ thread: 'aa', plan: 'Add a null check in src/a.ts; a.test.ts covers it.' }],
};

function parentOf(rig: McpRig) {
  const parent = sortParent(rig.store, ['aa', 'bb']);
  rig.store.tasks.markInProgress(parent.handle);
  return parent;
}

describe('mcp.finishTask with a fix request', () => {
  it('creates the child before the parent waits and names it in the result', async () => {
    await withRig(async (rig) => {
      const parent = parentOf(rig);
      const { token } = rig.boundRun(parent);
      const res = await rig
        .engine(token)
        .call('mcp.finishTask', { status: 'done-auto', notes: 'Thread aa: fix requested', fix: FIX });
      assert.equal(res.waiting_for_children, true);
      assert.equal(res.fix_task, 'Fix threads ion!5, null check');
      assert.equal(res.task.status, 'in progress');
      const kids = rig.store.tasks.children(parent.handle);
      assert.equal(kids.length, 1);
      assert.equal(kids[0]?.run_host, 'bartleby');
      assert.equal(kids[0]?.closed_at, null);
      assert.equal(promptValues(kids[0] as never)['thread_ids'], 'aa');
    });
  });

  it('escalates the parent and still creates the child when the run needs feedback', async () => {
    await withRig(async (rig) => {
      const parent = parentOf(rig);
      const { token } = rig.boundRun(parent);
      const res = await rig
        .engine(token)
        .call('mcp.finishTask', { status: 'needs feedback', notes: 'Thread bb: escalated', fix: FIX });
      assert.equal(res.task.status, 'needs feedback');
      assert.equal(res.fix_task, 'Fix threads ion!5, null check');
      const kids = rig.store.tasks.children(parent.handle);
      assert.equal(kids.length, 1);
      assert.equal(kids[0]?.status === 'new' || kids[0]?.status === 'in progress', true);
    });
  });

  it('leaves out fix_task when no fix was asked for', async () => {
    await withRig(async (rig) => {
      const parent = parentOf(rig);
      const { token } = rig.boundRun(parent);
      const res = await rig.engine(token).call('mcp.finishTask', { status: 'done-auto', notes: 'Thread aa: praised' });
      assert.equal('fix_task' in res, false);
      assert.deepEqual(rig.store.tasks.children(parent.handle), []);
    });
  });

  it('refuses a fix for a thread outside the task and writes nothing', async () => {
    await withRig(async (rig) => {
      const parent = parentOf(rig);
      const { token } = rig.boundRun(parent);
      const bad: McpFixRequest = { summary: 'x', threads: [{ thread: 'ff', plan: 'p' }] };
      const err = await refusal(
        rig.engine(token).call('mcp.finishTask', { status: 'done-auto', notes: 'n', fix: bad }),
      );
      assert.equal(err.code, 'invalid_value');
      assert.equal(err.field, 'fix');
      assert.deepEqual(rig.store.tasks.children(parent.handle), []);
      assert.equal(rig.store.tasks.get(parent.handle).status, 'in progress');
      const again = await rig.engine(token).call('mcp.finishTask', { status: 'done-auto', notes: 'n', fix: FIX });
      assert.equal(again.fix_task, 'Fix threads ion!5, null check');
    });
  });

  it('refuses a second fix request while a fix task is open', async () => {
    await withRig(async (rig) => {
      const parent = parentOf(rig);
      createFixChild(rig.store, parent, FIX);
      const { token } = rig.boundRun(parent);
      const err = await refusal(
        rig.engine(token).call('mcp.finishTask', {
          status: 'done-auto',
          notes: 'n',
          fix: { summary: 'two', threads: [{ thread: 'bb', plan: 'p' }] },
        }),
      );
      assert.equal(err.code, 'invalid_value');
      assert.match(err.message, /already has an open fix task/);
    });
  });

  it('refuses a fix passed by Mike', async () => {
    await withRig(async (rig) => {
      const parent = parentOf(rig);
      const err = await refusal(
        rig.engine().call('mcp.finishTask', { task: parent.name, status: 'done', notes: 'n', fix: FIX }),
      );
      assert.equal(err.code, 'not_allowed');
      assert.deepEqual(rig.store.tasks.children(parent.handle), []);
    });
  });

  it('refuses a fix from a job that has no fix tasks', async () => {
    await withRig(async (rig) => {
      const { token } = rig.boundRun();
      const err = await refusal(
        rig.engine(token).call('mcp.finishTask', { status: 'done-auto', notes: 'n', fix: FIX }),
      );
      assert.equal(err.code, 'invalid_value');
      assert.equal(err.field, 'fix');
      assert.match(err.message, /has no fix tasks/);
    });
  });

  it('hands the new child to the Bartleby launcher, not the Mac one', async () => {
    await withRig(async (rig) => {
      const parent = parentOf(rig);
      const { token } = rig.boundRun(parent);
      const res = await rig.engine(token).call('mcp.finishTask', { status: 'done-auto', notes: 'n', fix: FIX });
      await until(() => rig.bartlebyLauncher.requests.some((r) => r.task.name === res.fix_task));
      assert.equal(
        rig.launcher.requests.some((r) => r.task.name === res.fix_task),
        false,
      );
    });
  });
});
