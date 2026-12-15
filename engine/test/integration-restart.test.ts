/*
 * Integration: restart resilience and run controls on the built engine process. The engine is killed with
 * SIGKILL in the middle of a run and started again on the same root.
 *
 * Spec acceptance tests supported:
 *   02 AT-10 interrupted run retried once, then needs feedback
 *   02 AT-6 pause lets a running agent finish and starts nothing new, stop ends the agent and escalates,
 *           both survive a restart
 *   01 reliability: an engine crash loses no task
 *   03 AT-7 / 05 AT-6: no outward action is repeated by recovery
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, describe, it } from 'node:test';
import { RETRY_FAILED_NOTE, RETRY_NOTE } from '../src/queue/recovery.js';
import type { FakeGitLab } from './support/fake-gitlab.js';
import { isAlive } from './support/fake-claude.js';
import { ION, ItEngine, builtEnginePresent } from './support/it-engine.js';
import type { Scenario } from './support/scripted-claude.js';
import { pipelineGitLab, type PipelineState } from './support/pipelines.js';

const skip = builtEnginePresent() ? false : 'engine/dist is not built; run npm run build in engine/';

const job = (iid: number): number => 9000 + iid;
const exists = (p: string): boolean => fs.existsSync(p);

interface TaskRow {
  handle: string;
  name: string;
  status: string;
  notes: string;
}
interface RunRow {
  handle: string;
  outcome: string | null;
  is_retry: number;
}

async function addFailing(rig: ItEngine, state: PipelineState, iid: number): Promise<void> {
  const mr = await rig.addMr(iid);
  state.mrs.push({ iid, sha: mr.sha });
  state.pipelines[`${ION}!${iid}`] = [{ id: iid * 100, sha: mr.sha, status: 'failed' }];
  state.jobs[iid * 100] = [
    { id: job(iid), name: `job-${iid}`, status: 'failed', failure_reason: 'runner_system_failure' },
  ];
}

function gitlab(): { fake: FakeGitLab; state: PipelineState } {
  return pipelineGitLab({ extraRoutes: [['GET ^user$', () => ({ id: 7, username: 'mike' })]] });
}

const tasksOf = (rig: ItEngine): TaskRow[] => rig.rows<TaskRow>('select handle, name, status, notes from tasks');
const runsOf = (rig: ItEngine): RunRow[] =>
  rig.rows<RunRow>(
    'select t.handle as handle, r.outcome as outcome, r.is_retry as is_retry from runs r join tasks t on t.id = r.task_id order by r.id',
  );

describe('an engine killed in the middle of a run', { timeout: 240_000, skip }, () => {
  const { fake, state } = gitlab();
  let rig: ItEngine;
  let firstClaude = 0;
  let handle = '';

  after(async () => {
    await rig.close();
  });

  it('requeues the interrupted run once and repeats no outward action', async () => {
    rig = await ItEngine.create({ fake, pipelinesMode: 'live' });
    await addFailing(rig, state, 5);
    rig.setScenarios([
      {
        steps: [
          { call: 'add_note', args: { text: 'first attempt: infrastructure failure' } },
          { call: 'retry_job', args: { job: job(5) } },
          { write: 'midrun' },
          { wait: 'release' },
          { call: 'finish_task', args: { status: 'done-auto', notes: 'must never be recorded' } },
        ],
      },
    ]);
    await rig.start();
    await rig.waitUntil('the first run to be mid-flight', () => exists(rig.marker('midrun')));
    firstClaude = rig.startedPids()[0] as number;
    assert.equal(fake.writes().length, 1);
    handle = tasksOf(rig)[0]?.handle ?? '';
    assert.equal(tasksOf(rig)[0]?.status, 'in progress');

    await rig.crash();
    rig.setScenarios([{ steps: [{ write: 'midrun' }, { wait: 'release' }] }]);
    rig.clearMarkers();
    await rig.start();
    await rig.waitUntil('the retry run to start', () => exists(rig.marker('midrun')));

    const tasks = tasksOf(rig);
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0]?.status, 'in progress');
    assert.ok(tasks[0]?.notes.includes(RETRY_NOTE));
    assert.deepEqual(
      runsOf(rig).map((r) => [r.outcome, r.is_retry]),
      [
        ['interrupted', 0],
        [null, 1],
      ],
    );
    assert.equal(fake.writes().length, 1);
    assert.deepEqual(state.retried, [job(5)]);
  });

  it('leaves no agent process of the interrupted run behind', () => {
    assert.equal(isAlive(firstClaude), false, `the claude of the interrupted run (pid ${firstClaude}) is still alive`);
  });

  it('escalates the task when the retry is interrupted too, and starts no third run', async () => {
    const claudes = rig.allStartedPids().length;
    await rig.crash();
    rig.clearMarkers();
    await rig.start();
    await rig.waitUntil('the task to need Mike', () => tasksOf(rig)[0]?.status === 'needs feedback');
    const [task] = tasksOf(rig);
    assert.equal(task?.handle, handle);
    assert.ok(task?.notes.includes(RETRY_FAILED_NOTE));
    assert.deepEqual(
      runsOf(rig).map((r) => [r.outcome, r.is_retry]),
      [
        ['interrupted', 0],
        ['interrupted', 1],
      ],
    );
    const needs = await rig.call('tasks.needsMe', {});
    assert.equal(needs.items.length, 1);
    assert.equal(needs.items[0]?.handle, handle);
    assert.equal(rig.allStartedPids().length, claudes);
    assert.equal(fake.writes().length, 1);
    assert.equal((await rig.call('engine.status', {})).running.mac, 0);
  });

  it('exits cleanly on SIGTERM', async () => {
    assert.equal(await rig.terminate(), 0);
  });
});

describe('pause and stop on a held run, across restarts', { timeout: 420_000, skip }, () => {
  const { fake, state } = gitlab();
  let rig: ItEngine;

  after(async () => {
    await rig.close();
  });

  const holdThenFinish = (iid: number, until: string): Scenario[] => [
    {
      match: `${ION}!${iid}\\b`,
      steps: [
        { write: `midrun-${iid}` },
        { wait: until },
        { call: 'finish_task', args: { status: 'done-auto', notes: `finished ${iid}` } },
      ],
    },
  ];

  it('lets a running agent finish on pause and starts nothing new while paused', async () => {
    rig = await ItEngine.create({ fake, pipelinesMode: 'live' });
    await addFailing(rig, state, 7);
    rig.setScenarios(holdThenFinish(7, 'release-7'));
    await rig.start();
    await rig.waitUntil('the run for MR 7 to be mid-flight', () => exists(rig.marker('midrun-7')));
    const claude = rig.startedPids()[0] as number;

    assert.equal((await rig.call('engine.pause', {})).state, 'paused');
    await addFailing(rig, state, 8);
    rig.setScenarios([...holdThenFinish(7, 'release-7'), ...holdThenFinish(8, 'release-8')]);
    const skipped = (): number =>
      rig
        .engineLog()
        .split('\n')
        .filter((l) => l.includes('cycle skipped: engine paused')).length;
    await rig.waitUntil('a cycle to be skipped while paused', () => skipped() > 0, 100_000);
    assert.equal(isAlive(claude), true);
    assert.equal(rig.startedPids().length, 1);
    assert.deepEqual(
      tasksOf(rig).map((t) => t.name),
      [`Pipelines ${ION.split('/')[1]}!7, failed job-7`],
    );

    fs.writeFileSync(rig.marker('release-7'), '');
    await rig.waitUntil('the held run to finish after the pause', () => tasksOf(rig)[0]?.status === 'done-auto');
    assert.equal(rig.startedPids().length, 1);
    assert.equal(tasksOf(rig).length, 1);
  });

  it('keeps the paused state across a crash, and resumes into new work', async () => {
    await rig.crash();
    await rig.start();
    assert.equal((await rig.call('engine.status', {})).state, 'paused');
    await rig.waitUntil(
      'a cycle to be skipped after the restart',
      () => rig.engineLog().includes('cycle skipped: engine paused'),
      100_000,
    );
    assert.equal(tasksOf(rig).length, 1);
    await addFailing(rig, state, 9);
    rig.setScenarios([...holdThenFinish(8, 'release-8'), ...holdThenFinish(9, 'release-9')]);
    assert.equal((await rig.call('engine.resume', {})).state, 'running');
    await rig.waitUntil(
      'both new runs to be mid-flight',
      () => exists(rig.marker('midrun-8')) && exists(rig.marker('midrun-9')),
      120_000,
    );
    assert.equal((await rig.call('engine.status', {})).running.mac, 2);
  });

  it('ends the running agents on stop, escalates their tasks, and stays stopped across a crash', async () => {
    const pids = rig.startedPids();
    assert.ok(pids.length >= 2);
    const stopped = await rig.call('engine.stop', {});
    assert.equal(stopped.state, 'stopped');
    for (const pid of pids) {
      await rig.waitUntil(`claude ${pid} to end`, () => !isAlive(pid), 15_000);
    }
    const needs = await rig.call('tasks.needsMe', {});
    assert.equal(needs.items.length, 2);
    for (const item of needs.items) {
      const detail = await rig.call('tasks.get', { task: item.handle });
      assert.match(detail.notes, /Stopped by Mike\./);
      assert.match(detail.runs.at(-1)?.outcome ?? '', /^Stopped/);
    }
    assert.equal((await rig.call('engine.status', {})).running.mac, 0);

    await rig.crash();
    await rig.start();
    assert.equal((await rig.call('engine.status', {})).state, 'stopped');
    assert.equal((await rig.call('tasks.needsMe', {})).items.length, 2);
    assert.equal(fake.writes().length, 0);
  });

  it('exits cleanly on SIGTERM and leaves no process behind', async () => {
    assert.equal(await rig.terminate(), 0);
    assert.deepEqual(await rig.lingering(), []);
  });
});
