import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { RunBindings } from '../src/runs/bindings.js';
import { loadJob } from '../src/jobs/job-file.js';
import { fixtureLines } from './support/fake-claude.js';
import { refusal } from './support/api.js';
import { testMcp } from './support/mcp.js';
import { makeRunRig } from './support/run-rig.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

const NEVER_ISSUED = 'rb_cccccccccccccccccccccccccccccccc'; // gitleaks:allow

describe('run binding lifetime', () => {
  it('stops working when the run ends and leaves the notes alone', async () => {
    const rig = await testMcp();
    try {
      const { token } = rig.boundRun();
      await rig.engine(token).call('mcp.addNote', { text: 'during' });
      const before = rig.store.tasks.get(rig.pipelines.handle).notes;
      rig.bindings.revoke(token);
      const err = await refusal(rig.engine(token).call('mcp.addNote', { text: 'late' }));
      assert.equal(err.code, 'not_allowed');
      assert.match(err.message, /run has ended/);
      assert.equal(rig.store.tasks.get(rig.pipelines.handle).notes, before);
    } finally {
      await rig.close();
    }
  });

  it('never falls back to Mike for an expired or unknown binding', async () => {
    const rig = await testMcp();
    try {
      const { token } = rig.boundRun();
      rig.bindings.revoke(token);
      const before = rig.store.tasks.listOpen('ad-hoc').length;
      const statusBefore = rig.store.tasks.get(rig.pipelines.handle).status;
      for (const t of [token, NEVER_ISSUED]) {
        const err = await refusal(
          rig.engine(t).call('mcp.createTask', { subject: 'sneak', ref: 'sc-50', prompt: 'x' }),
        );
        assert.equal(err.code, 'not_allowed');
        assert.equal((await refusal(rig.engine(t).call('mcp.listTasks', {}))).code, 'not_allowed');
        assert.equal(
          (await refusal(rig.engine(t).call('mcp.getTask', { task: rig.pipelines.name }))).code,
          'not_allowed',
        );
        assert.equal(
          (
            await refusal(
              rig.engine(t).call('mcp.finishTask', { task: rig.pipelines.name, status: 'done', notes: 'x' }),
            )
          ).code,
          'not_allowed',
        );
      }
      assert.equal(rig.store.tasks.listOpen('ad-hoc').length, before);
      assert.equal(rig.store.tasks.get(rig.pipelines.handle).status, statusBefore);
    } finally {
      await rig.close();
    }
  });

  it('does not survive an engine restart', () => {
    const first = new RunBindings();
    const issued = first.issue({ task: 'tk_aaaaaaaaaaaaaaaa', runId: 1, job: 'ad-hoc', runMode: 'live' });
    assert.ok(first.resolve(issued.token));
    assert.equal(new RunBindings().resolve(issued.token), undefined);
  });

  it('refuses a binding on a method the app uses', async () => {
    const rig = await testMcp();
    try {
      const { token } = rig.boundRun();
      const err = await refusal(rig.engine(token).call('tasks.get', { task: rig.pipelines.handle }));
      assert.equal(err.code, 'bad_request');
      assert.equal(err.field, '/binding');
    } finally {
      await rig.close();
    }
  });
});

describe('launcher with the engine API', () => {
  async function runWith(
    report: boolean,
  ): Promise<{ outcome: string | undefined; finishNotes: string | null | undefined; status: string }> {
    const mcp = await testMcp();
    try {
      const run = await makeRunRig();
      const loaded = await loadJob(run.checkout, 'ad-hoc');
      if (!loaded.ok) throw new Error('job did not load');
      const task = mcp.store.tasks.create({
        job: 'ad-hoc',
        ref: 'adhoc-1',
        subject: 'look',
        created_by: 'mike',
        prompt: 'look at things',
      });
      const hold = path.join(path.dirname(run.dump), 'go');
      const launcher = run.launcher(
        { lines: fixtureLines('success'), holdUntil: hold },
        { store: mcp.store, bindings: mcp.bindings },
      );
      const pending = launcher.run({ task, job: loaded.job });
      pending.catch((e: unknown) => console.error('LAUNCH', e));
      for (let i = 0; i < 400 && !fs.existsSync(path.join(run.dump, 'argv')); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      const argv = fs.readFileSync(path.join(run.dump, 'argv'), 'utf8').split('\n');
      const config = JSON.parse(fs.readFileSync(argv[argv.indexOf('--mcp-config') + 1] as string, 'utf8')) as {
        mcpServers: { friday: { env: { FRIDAY_RUN_BINDING: string } } };
      };
      const token = config.mcpServers.friday.env.FRIDAY_RUN_BINDING;
      if (report) {
        await mcp.engine(token).call('mcp.addNote', { text: 'Verdict: ready for approval' });
        const res = await mcp.engine(token).call('mcp.finishTask', { status: 'done-auto', notes: 'All fine.' });
        assert.equal(res.task.status, 'done-auto');
      }
      fs.writeFileSync(hold, '');
      const result = await pending;
      const late = await refusal(mcp.engine(token).call('mcp.addNote', { text: 'late' }));
      assert.equal(late.code, 'not_allowed');
      return {
        outcome: result?.outcome,
        finishNotes: result?.finishNotes,
        status: mcp.store.tasks.get(task.handle).status,
      };
    } finally {
      await mcp.close();
    }
  }

  it('records a reported run when the agent calls finish_task through the API', async () => {
    const out = await runWith(true);
    assert.equal(out.outcome, 'reported');
    assert.equal(out.status, 'done-auto');
    assert.equal(out.finishNotes, 'All fine.');
  });

  it('records no_report and escalates when the agent never calls finish_task', async () => {
    const out = await runWith(false);
    assert.equal(out.outcome, 'no_report');
    assert.equal(out.status, 'needs feedback');
    assert.equal(out.finishNotes, null);
  });
});
