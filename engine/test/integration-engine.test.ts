/*
 * Integration: the built engine as a separate process, driven only through its socket API and the Friday MCP
 * server that a (scripted) claude session talks to. Only external systems are faked: GitLab (HTTP fake), the
 * git remote (a local repository), Bartleby and claude.
 *
 * Spec acceptance tests supported:
 *   02 AT-1 one open task per ref, 02 AT-5 quiet cycle starts no agent, 02 AT-6 pause and stop, 02 AT-8 names only
 *   03 AT-7 dry-run performs nothing, 05 AT-6 infrastructure retry, 05 AT-10 jobs start in dry-run
 *   06 AT-8 disabled jobs stay quiet, 06 AT-3 prompt edit applies to a new run (via job file reload)
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { ION, ItEngine, builtEnginePresent } from './support/it-engine.js';
import { pipelineGitLab } from './support/pipelines.js';

const skip = builtEnginePresent() ? false : 'engine/dist is not built; run npm run build in engine/';

const JOB_1 = 9001;
const JOB_2 = 9002;

describe('engine end to end on a temp root', { timeout: 300_000, skip }, () => {
  const { fake, state } = pipelineGitLab({
    extraRoutes: [['GET ^user$', () => ({ id: 7, username: 'mike' })]],
  });
  let rig: ItEngine;

  before(async () => {
    rig = await ItEngine.create({ fake });
    const mr = await rig.addMr(5);
    state.mrs.push({ iid: 5, sha: mr.sha });
    state.pipelines[`${ION}!5`] = [{ id: 501, sha: mr.sha, status: 'failed' }];
    state.jobs[501] = [{ id: JOB_1, name: 'unit-tests', status: 'failed', failure_reason: 'runner_system_failure' }];
    rig.setScenarios([
      {
        steps: [
          {
            call: 'add_note',
            args: { text: 'unit-tests failed with runner_system_failure, which is infrastructure.' },
          },
          { call: 'retry_job', args: { job: JOB_1 } },
          {
            call: 'finish_task',
            args: { status: 'done-auto', notes: 'Retried unit-tests: runner_system_failure.' },
          },
        ],
      },
    ]);
    await rig.start();
  });

  after(async () => {
    await rig.close();
  });

  it('ships every job in dry-run', async () => {
    const jobs = await rig.call('jobs.list', {});
    const modes = Object.fromEntries(jobs.jobs.map((j) => [j.key, j.settings?.mode]));
    assert.deepEqual(modes, {
      'ad-hoc': 'dry-run',
      reviews: 'dry-run',
      'mr-comments': 'dry-run',
      pipelines: 'dry-run',
      rebases: 'dry-run',
    });
  });

  it('turns a failed pipeline into one task, runs it in dry-run, and sends nothing to GitLab', async () => {
    const handled = await rig.waitUntil('the first task to close done-auto', async () => {
      const list = await rig.call('tasks.handled', {});
      return list.items.length > 0 ? list : undefined;
    });
    assert.equal(handled.items.length, 1);
    const row = handled.items[0];
    assert.ok(row);
    assert.match(row.name, /ion!5/);
    assert.equal(row.status, 'done-auto');
    assert.equal(row.job, 'pipelines');

    const detail = await rig.waitUntil('the run to end', async () => {
      const d = await rig.call('tasks.get', { task: row.handle });
      return d.runs[0]?.ended_at ? d : undefined;
    });
    assert.equal(detail.task.status, 'done-auto');
    assert.match(detail.notes, /runner_system_failure, which is infrastructure/);
    assert.match(detail.notes, /Retried unit-tests/);
    assert.equal(detail.runs.length, 1);
    assert.equal(detail.runs[0]?.host, 'mac');
    assert.equal(detail.runs[0]?.cost_usd, 0.12);
    assert.equal(detail.cost_usd, 0.12);
    assert.deepEqual(
      detail.outward_actions.map((a) => `${a.action}:${a.result}`),
      ['retry_job:would'],
    );
    assert.equal(fake.writes().length, 0);
    assert.deepEqual(state.retried, []);
    assert.equal((await rig.call('tasks.needsMe', {})).items.length, 0);

    const retry = rig.log().find((e) => e.call === 'retry_job');
    assert.ok(retry);
    assert.equal(retry.isError, false);
    assert.match(retry.text ?? '', /would/);
  });

  it('keeps one task per ref across later cycles and starts one agent per finding', async () => {
    const before = rig.startedPids().length;
    const cycles = (): number =>
      rig
        .engineLog()
        .split('\n')
        .filter((l) => l.includes('cycle finished')).length;
    const seen = cycles();
    await rig.waitUntil('another cycle to finish', () => cycles() > seen, 90_000);
    assert.equal(rig.startedPids().length, before);
    assert.equal((await rig.call('tasks.handled', {})).items.length, 1);
  });

  it('runs live after the mode is switched, and the retry reaches GitLab exactly once', async () => {
    const changed = await rig.call('jobs.setField', { job: 'pipelines', field: 'mode', value: 'live' });
    assert.equal(changed.settings?.mode, 'live');
    await rig.waitUntil('the engine to reload the job file', async () => {
      const jobs = await rig.call('jobs.list', {});
      return jobs.jobs.find((j) => j.key === 'pipelines')?.settings?.mode === 'live' ? true : undefined;
    });

    const mr = await rig.addMr(6);
    state.mrs.push({ iid: 6, sha: mr.sha });
    state.pipelines[`${ION}!6`] = [{ id: 601, sha: mr.sha, status: 'failed' }];
    state.jobs[601] = [{ id: JOB_2, name: 'lint', status: 'failed', failure_reason: 'runner_system_failure' }];
    rig.setScenarios([
      {
        steps: [
          { call: 'add_note', args: { text: 'lint was an infrastructure failure; retried once.' } },
          { call: 'retry_job', args: { job: JOB_2 } },
          { call: 'add_note', args: { text: 'Retry sent.' } },
          {
            call: 'finish_task',
            args: { status: 'needs feedback', notes: 'Retried lint. Mike should look if it fails again.' },
          },
        ],
      },
    ]);

    const needs = await rig.waitUntil(
      'the live task to need Mike',
      async () => {
        const list = await rig.call('tasks.needsMe', {});
        return list.items.length > 0 ? list : undefined;
      },
      150_000,
    );
    assert.equal(needs.items.length, 1);
    const row = needs.items[0];
    assert.ok(row);
    assert.match(row.name, /ion!6/);
    assert.equal(row.status, 'needs feedback');
    assert.match(row.notes_first_line, /Pipeline 601 .* failed: lint \(runner_system_failure\)/);

    const writes = fake.writes();
    assert.equal(writes.length, 1);
    assert.equal(writes[0]?.method, 'POST');
    assert.match(writes[0]?.path ?? '', new RegExp(`^projects/metarouter%2Fion/jobs/${JOB_2}/retry$`));
    assert.deepEqual(state.retried, [JOB_2]);

    const detail = await rig.waitUntil('the run to end', async () => {
      const d = await rig.call('tasks.get', { task: row.handle });
      return d.runs[0]?.ended_at ? d : undefined;
    });
    assert.deepEqual(
      detail.outward_actions.map((a) => `${a.action}:${a.result}`),
      ['retry_job:done'],
    );
    assert.match(detail.notes, /lint was an infrastructure failure; retried once/);
    assert.match(detail.notes, /Retry sent/);
    assert.match(detail.notes, /Retried lint\. Mike should look/);
    assert.equal(rig.startedPids().length, 2);
    assert.equal((await rig.call('engine.status', {})).needs_me_count, 1);

    const first = (await rig.call('tasks.handled', {})).items[0];
    assert.ok(first);
    const firstDetail = await rig.call('tasks.get', { task: first.handle });
    assert.deepEqual(
      firstDetail.outward_actions.map((a) => `${a.action}:${a.result}`),
      ['retry_job:would'],
    );

    const done = await rig.call('tasks.done', { task: row.handle });
    assert.equal(done.status, 'done');
    assert.equal((await rig.call('tasks.needsMe', {})).items.length, 0);
    assert.equal((await rig.call('tasks.get', { task: row.handle })).task.status, 'done');
    assert.equal(fake.writes().length, 1);
  });

  it('never shows a numeric task id in a task name, a note or an MCP reply', async () => {
    const texts: string[] = [];
    for (const row of (await rig.call('tasks.handled', {})).items) {
      const d = await rig.call('tasks.get', { task: row.handle });
      texts.push(d.task.name, d.notes);
    }
    for (const e of rig.log()) texts.push(e.text ?? '');
    for (const t of texts) assert.doesNotMatch(t, /\btask[ _#]?\d+\b/i);
  });

  it('pauses, resumes and stops on request', async () => {
    const paused = await rig.call('engine.pause', {});
    assert.equal(paused.state, 'paused');
    assert.equal((await rig.call('engine.status', {})).state, 'paused');
    const resumed = await rig.call('engine.resume', {});
    assert.equal(resumed.state, 'running');
    const stopped = await rig.call('engine.stop', {});
    assert.equal(stopped.state, 'stopped');
    assert.equal(stopped.running.mac, 0);
    assert.equal((await rig.call('engine.status', {})).state, 'stopped');
    assert.equal((await rig.call('engine.resume', {})).state, 'running');
  });

  it('exits cleanly on SIGTERM and leaves no process behind', async () => {
    const code = await rig.terminate();
    assert.equal(code, 0);
    assert.deepEqual(await rig.lingering(), []);
    for (const pid of rig.startedPids()) {
      assert.throws(() => process.kill(pid, 0), /ESRCH/);
    }
  });
});
