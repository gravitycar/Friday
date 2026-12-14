import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { ALL_JOB_FILES, refusal } from './support/api.js';
import { testMcp, type McpRig } from './support/mcp.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

async function withRig(fn: (rig: McpRig) => Promise<void>): Promise<void> {
  const rig = await testMcp();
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

describe('mcp task handlers', () => {
  it('starts a task Mike creates and holds a task an agent creates', async () => {
    await withRig(async (rig) => {
      const { token } = rig.boundRun();
      const mine = await rig.engine().call('mcp.createTask', { subject: 'tidy', ref: 'sc-1', prompt: 'Tidy.' });
      assert.equal(mine.created_by, 'mike');
      assert.equal(mine.awaiting_approval, false);
      await until(() => rig.launcher.requests.some((r) => r.task.name === mine.name));
      const theirs = await rig
        .engine(token)
        .call('mcp.createTask', { subject: 'audit', ref: 'sc-2', prompt: 'Audit.' });
      assert.equal(theirs.created_by, 'agent');
      assert.equal(theirs.awaiting_approval, true);
      await new Promise((r) => setTimeout(r, 50));
      assert.ok(!rig.launcher.requests.some((r) => r.task.name === theirs.name));
      assert.ok(rig.store.tasks.listNeedsMe().some((t) => t.name === theirs.name));
    });
  });

  it('refuses a second open task for one ref', async () => {
    await withRig(async (rig) => {
      await rig.engine().call('mcp.createTask', { subject: 'a', ref: 'sc-3', prompt: 'x' });
      const err = await refusal(rig.engine().call('mcp.createTask', { subject: 'b', ref: 'sc-3', prompt: 'x' }));
      assert.equal(err.code, 'not_allowed');
    });
  });

  it('lets a run finish its own task once and then refuses', async () => {
    await withRig(async (rig) => {
      const { token } = rig.boundRun();
      const res = await rig.engine(token).call('mcp.finishTask', { status: 'done-auto', notes: 'Done.' });
      assert.equal(res.task.status, 'done-auto');
      assert.equal(rig.bindings.resolve(token)?.reported, true);
      const again = await refusal(rig.engine(token).call('mcp.finishTask', { status: 'done-auto', notes: 'Again.' }));
      assert.equal(again.code, 'not_allowed');
    });
  });

  it('closes a task as done when Mike finishes it', async () => {
    await withRig(async (rig) => {
      rig.store.tasks.escalate(rig.pipelines.handle, 'Question.');
      const res = await rig
        .engine()
        .call('mcp.finishTask', { task: rig.pipelines.name, status: 'done-auto', notes: 'Settled.' });
      assert.equal(res.task.status, 'done');
    });
  });

  it('refuses a run that writes to or reads another task', async () => {
    await withRig(async (rig) => {
      const other = rig.reviews(9);
      const { token } = rig.boundRun();
      const write = await refusal(rig.engine(token).call('mcp.addNote', { task: other.name, text: 'x' }));
      assert.equal(write.code, 'not_allowed');
      assert.ok(write.message.includes(rig.pipelines.name));
      const read = await refusal(rig.engine(token).call('mcp.getTask', { task: other.name }));
      assert.equal(read.code, 'not_allowed');
    });
  });

  it('refuses an expired or unknown binding without falling back to Mike', async () => {
    await withRig(async (rig) => {
      const { token } = rig.boundRun();
      rig.bindings.revoke(token);
      const ended = await refusal(rig.engine(token).call('mcp.addNote', { text: 'late' }));
      assert.equal(ended.code, 'not_allowed');
      const unknown = await refusal(
        rig
          .engine('rb_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')
          .call('mcp.createTask', { subject: 's', ref: 'sc-4', prompt: 'p' }),
      );
      assert.equal(unknown.code, 'not_allowed');
      assert.equal(rig.store.tasks.listOpen('ad-hoc').length, 0);
    });
  });

  it('refuses a binding on a method the app uses', async () => {
    await withRig(async (rig) => {
      const { token } = rig.boundRun();
      const err = await refusal(rig.engine(token).call('tasks.get', { task: rig.pipelines.handle }));
      assert.equal(err.code, 'bad_request');
      assert.equal(err.field, '/binding');
    });
  });

  it('keeps GitLab reads and actions to runs and sends actions through the gate', async () => {
    await withRig(async (rig) => {
      const mike = await refusal(
        rig.engine().call('mcp.gitlabRead', { path: 'projects/metarouter%2Fion/merge_requests/4657' }),
      );
      assert.equal(mike.code, 'not_allowed');
      const { token } = rig.boundRun(rig.pipelines, 'dry-run');
      const read = await rig
        .engine(token)
        .call('mcp.gitlabRead', { path: 'projects/metarouter%2Fion/merge_requests/4657' });
      assert.equal((read.data as { iid: number }).iid, 4657);
      const escape = await refusal(rig.engine(token).call('mcp.gitlabRead', { path: '../../oauth/token' }));
      assert.equal(escape.code, 'invalid_value');
      const would = await rig.engine(token).call('mcp.action', { action: 'retry_job', request: { job: 88 } });
      assert.equal(would.result, 'would');
      const other = await rig
        .engine(token)
        .call('mcp.action', { action: 'retry_job', request: { job: 88, ref: 'metarouter/ion!4658' } });
      assert.equal(other.result, 'refused');
      assert.equal(rig.fakeGitLab.writes().length, 0);
    });
  });

  it('answers with names and no task handle', async () => {
    await withRig(async (rig) => {
      const { token } = rig.boundRun();
      const list = await rig.engine(token).call('mcp.listTasks', {});
      const detail = await rig.engine(token).call('mcp.getTask', {});
      const text = JSON.stringify([list, detail]);
      assert.ok(!/tk_[a-z2-7]{16}/.test(text));
      assert.ok(!/"(id|handle)"/.test(text));
      assert.equal(list.tasks[0]?.name, rig.pipelines.name);
    });
  });
  it('holds an agent task until Mike approves it and then starts it', async () => {
    await withRig(async (rig) => {
      const { token } = rig.boundRun();
      const theirs = await rig
        .engine(token)
        .call('mcp.createTask', { subject: 'audit', ref: 'sc-20', prompt: 'Audit.' });
      const row = rig.store.tasks.findByName(theirs.name)[0];
      assert.ok(row);
      await rig.client.call('tasks.approve', { task: row.handle });
      await until(() => rig.launcher.requests.some((r) => r.task.name === theirs.name));
    });
  });

  it('stores the host an ad-hoc task asks for', async () => {
    await withRig(async (rig) => {
      const made = await rig
        .engine()
        .call('mcp.createTask', { subject: 'b', ref: 'sc-21', prompt: 'x', host: 'bartleby' });
      assert.equal(rig.store.tasks.findByName(made.name)[0]?.run_host, 'bartleby');
    });
  });

  it('filters lists by status and search and reports more', async () => {
    await withRig(async (rig) => {
      rig.reviews(1);
      rig.reviews(2);
      rig.store.tasks.escalate(rig.reviews(3).handle, 'Question.');
      const needs = await rig.engine().call('mcp.listTasks', { status: 'needs me' });
      assert.ok(needs.tasks.length >= 1);
      assert.ok(needs.tasks.every((t) => t.status === 'needs feedback' || t.awaiting_approval));
      const found = await rig.engine().call('mcp.listTasks', { search: 'ion!4657' });
      assert.deepEqual(
        found.tasks.map((t) => t.name),
        [rig.pipelines.name],
      );
      const page = await rig.engine().call('mcp.listTasks', { limit: 1 });
      assert.equal(page.tasks.length, 1);
      assert.equal(page.more, true);
    });
  });

  it('finds a task by name ignoring case for a run and shows its parent and children', async () => {
    await withRig(async (rig) => {
      const parent = rig.reviews(1);
      const child = rig.reviews(2, { parent: parent.handle });
      const { token } = rig.boundRun(parent);
      const detail = await rig.engine(token).call('mcp.getTask', { task: child.name.toUpperCase() });
      assert.equal(detail.task.name, child.name);
      assert.deepEqual(detail.parent, { name: parent.name, status: rig.store.tasks.get(parent.handle).status });
      const own = await rig.engine(token).call('mcp.getTask', { task: parent.name.toLowerCase() });
      assert.deepEqual(own.children, [{ name: child.name, status: rig.store.tasks.get(child.handle).status }]);
      const up = await rig.engine(rig.boundRun(child).token).call('mcp.getTask', { task: parent.name });
      assert.equal(up.task.name, parent.name);
    });
  });

  it('refuses a run reading a sibling of its own task', async () => {
    await withRig(async (rig) => {
      const parent = rig.reviews(1);
      const child = rig.reviews(2, { parent: parent.handle });
      const sibling = rig.reviews(3, { parent: parent.handle });
      const { token } = rig.boundRun(child);
      const err = await refusal(rig.engine(token).call('mcp.getTask', { task: sibling.name }));
      assert.equal(err.code, 'not_allowed');
      const list = await rig.engine(token).call('mcp.listTasks', {});
      assert.deepEqual(list.tasks.map((t) => t.name).sort(), [child.name, parent.name].sort());
    });
  });

  it('shows a run only family members in a detail, and hides whether other tasks exist', async () => {
    await withRig(async (rig) => {
      const parent = rig.reviews(1);
      const child = rig.reviews(2, { parent: parent.handle });
      const sibling = rig.reviews(3, { parent: parent.handle });
      const grandchild = rig.reviews(4, { parent: child.handle });
      const { token } = rig.boundRun(child);
      const up = await rig.engine(token).call('mcp.getTask', { task: parent.name });
      assert.deepEqual(
        up.children.map((c) => c.name),
        [child.name],
      );
      assert.ok(!JSON.stringify(up).includes(sibling.name));
      const own = await rig.engine(token).call('mcp.getTask', {});
      assert.deepEqual(
        own.children.map((c) => c.name),
        [grandchild.name],
      );
      const down = await rig.engine(rig.boundRun(parent).token).call('mcp.getTask', { task: child.name });
      assert.deepEqual(down.children, []);
      const real = await refusal(rig.engine(token).call('mcp.getTask', { task: sibling.name }));
      const missing = await refusal(rig.engine(token).call('mcp.getTask', { task: 'No such task' }));
      assert.equal(real.code, 'not_allowed');
      assert.equal(missing.code, real.code);
      assert.equal(missing.message, real.message);
    });
  });

  it('reports an unknown name as not found for Mike and as not allowed for a run', async () => {
    await withRig(async (rig) => {
      assert.equal((await refusal(rig.engine().call('mcp.getTask', { task: 'No such' }))).code, 'not_found');
      const { token } = rig.boundRun();
      assert.equal((await refusal(rig.engine(token).call('mcp.getTask', { task: 'No such' }))).code, 'not_allowed');
      assert.equal((await refusal(rig.engine().call('mcp.addNote', { text: 'x' }))).field, 'task');
    });
  });

  it('refuses a name shared by two open tasks', async () => {
    await withRig(async (rig) => {
      const a = rig.reviews(1);
      rig.store.tasks.create({ job: 'pipelines', ref: a.ref, name: a.name, created_by: 'job' });
      const err = await refusal(rig.engine().call('mcp.getTask', { task: a.name }));
      assert.equal(err.code, 'invalid_value');
    });
  });

  it('stops the running agent when Mike finishes its task', async () => {
    await withRig(async (rig) => {
      const mine = await rig.engine().call('mcp.createTask', { subject: 'run me', ref: 'sc-30', prompt: 'x' });
      await until(() => rig.launcher.requests.some((r) => r.task.name === mine.name));
      const req = rig.launcher.requests.find((r) => r.task.name === mine.name);
      assert.ok(req);
      await rig.engine().call('mcp.finishTask', { task: mine.name, status: 'done', notes: 'Enough.' });
      assert.equal(req.signal.aborted, true);
    });
  });

  it('escalates a run that finishes needing feedback and keeps the notes', async () => {
    await withRig(async (rig) => {
      const { token } = rig.boundRun();
      const res = await rig.engine(token).call('mcp.finishTask', { status: 'needs feedback', notes: 'Which one?' });
      assert.equal(res.task.status, 'needs feedback');
      assert.ok(rig.store.tasks.get(rig.pipelines.handle).notes.includes('Which one?'));
    });
  });

  it('makes a parent wait for its open child when a run finishes it', async () => {
    await withRig(async (rig) => {
      const parent = rig.reviews(1);
      rig.reviews(2, { parent: parent.handle });
      const { token } = rig.boundRun(parent);
      const res = await rig.engine(token).call('mcp.finishTask', { status: 'done-auto', notes: 'Mine is done.' });
      assert.equal(res.waiting_for_children, true);
      assert.equal(res.task.status, 'in progress');
    });
  });

  it('keeps the task open when a second finish is refused', async () => {
    await withRig(async (rig) => {
      const { token } = rig.boundRun();
      await rig.engine(token).call('mcp.finishTask', { status: 'needs feedback', notes: 'One.' });
      const again = await refusal(rig.engine(token).call('mcp.finishTask', { status: 'done-auto', notes: 'Two.' }));
      assert.equal(again.code, 'not_allowed');
      assert.equal(rig.store.tasks.get(rig.pipelines.handle).status, 'needs feedback');
    });
  });

  it('refuses a run that says done', async () => {
    await withRig(async (rig) => {
      const { token } = rig.boundRun();
      const err = await refusal(rig.engine(token).call('mcp.finishTask', { status: 'done', notes: 'x' }));
      assert.equal(err.code, 'invalid_value');
      assert.equal(err.field, 'status');
      assert.equal(rig.bindings.resolve(token)?.reported, false);
    });
  });

  it('refuses Mike an outward action', async () => {
    await withRig(async (rig) => {
      const err = await refusal(
        rig.engine().call('mcp.action', { action: 'post_mr_comment', request: { body: 'hi' } }),
      );
      assert.equal(err.code, 'not_allowed');
    });
  });

  it('passes the run binding to the gate and writes with the generated note', async () => {
    const live = ALL_JOB_FILES['jobs/pipelines/job.md']?.replace('mode: dry-run', 'mode: live') ?? '';
    const rig = await testMcp({ files: { ...ALL_JOB_FILES, 'jobs/pipelines/job.md': live } });
    try {
      const seen: unknown[] = [];
      const real = rig.gate.request.bind(rig.gate);
      rig.gate.request = (ctx, raw) => {
        seen.push(ctx, raw);
        return real(ctx, raw);
      };
      const { token, runId } = rig.boundRun(rig.pipelines, 'live');
      const out = await rig.engine(token).call('mcp.action', { action: 'retry_job', request: { job: 88 } });
      assert.equal(out.result, 'done');
      assert.deepEqual(seen[0], { task: rig.pipelines.handle, runId, origin: 'agent', runMode: 'live' });
      assert.equal((seen[1] as { ref: string }).ref, rig.pipelines.ref);
      assert.equal(rig.fakeGitLab.writes().length, 1);
    } finally {
      await rig.close();
    }
  });

  it('describes the bound run and an unbound session', async () => {
    await withRig(async (rig) => {
      const none = await rig.engine().call('mcp.session', {});
      assert.deepEqual(none, { bound: false, task: null, job: null, mode: null, actions: [] });
      const { token } = rig.boundRun(rig.pipelines, 'dry-run');
      const bound = await rig.engine(token).call('mcp.session', {});
      assert.deepEqual(bound, {
        bound: true,
        task: rig.pipelines.name,
        job: 'pipelines',
        mode: 'dry-run',
        actions: ['retry_job'],
      });
    });
  });
});
