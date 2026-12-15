import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { JobFile } from '../src/jobs/job-file.js';
import {
  JobSettingsMissingError,
  MAX_RETRIES_PER_COMMIT,
  pipelinesRetryCheck,
  retryLimit,
} from '../src/jobs/pipelines/retry-limit.js';
import type { PreparedAction } from '../src/actions/types.js';
import { testGate } from './support/gate.js';
import { SHA_A, SHA_B, loadPipelinesJob, pipelineRoutes } from './support/pipelines.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

const REF = 'metarouter/ion!5';

function withLimit(limit: number): JobFile {
  const job = loadPipelinesJob();
  return { ...job, settings: { ...job.settings, options: { ...job.settings.options, retry_limit: limit } } };
}

function rig(
  opts: {
    job?: () => JobFile | null;
    modes?: 'live' | 'dry-run';
    headA?: string | null;
    headB?: string;
    promptA?: string;
  } = {},
) {
  const g = pipelineRoutes({
    mrs: [
      { iid: 5, sha: SHA_A },
      { iid: 6, sha: SHA_B },
    ],
    pipelines: {
      [REF]: [{ id: 500, sha: SHA_A, status: 'failed' }],
      'metarouter/ion!6': [{ id: 600, sha: SHA_B, status: 'failed' }],
    },
    jobs: {
      500: [
        { id: 88, name: 'unit', status: 'failed' },
        { id: 89, name: 'lint', status: 'failed' },
      ],
      600: [{ id: 99, name: 'unit', status: 'failed' }],
    },
  });
  const live = opts.job ?? (() => loadPipelinesJob());
  const h = testGate({
    routes: g.routes,
    checks: { pipelines: { retry_job: pipelinesRetryCheck(live) } },
    modes: { pipelines: opts.modes ?? 'live' },
  });
  const headPrompt = (sha: string) => JSON.stringify({ head_sha: sha, pipeline_sha: sha });
  const t = h.task(
    'pipelines',
    REF,
    opts.promptA !== undefined
      ? { prompt: opts.promptA }
      : opts.headA === null
        ? {}
        : { prompt: headPrompt(opts.headA ?? SHA_A) },
  );
  const t2 = h.task('pipelines', 'metarouter/ion!6', { prompt: headPrompt(opts.headB ?? SHA_B) });
  const request = (job: number, task = t, ref = REF) =>
    h.gate.request({ task: task.handle, runId: task.runId, origin: 'agent' }, { action: 'retry_job', ref, job });
  return { state: g.state, fake: h.fake, h, t, t2, request };
}

describe('retry limit gate check', () => {
  it('allows two retries of the same job and commit', async () => {
    const r = rig();
    const first = await r.request(88);
    assert.equal(first.result, 'done');
    r.state.jobs[500]!.push({ id: 90, name: 'unit', status: 'failed' });
    const second = await r.request(90);
    assert.equal(second.result, 'done');
    assert.equal(r.fake.writes().length, 2);
  });

  it('refuses the third retry with the job, short sha and limit', async () => {
    const r = rig();
    await r.request(88);
    r.state.jobs[500]!.push({ id: 90, name: 'unit', status: 'failed' });
    await r.request(90);
    r.state.jobs[500]!.push({ id: 91, name: 'unit', status: 'failed' });
    const third = await r.request(91);
    assert.equal(third.result, 'refused');
    assert.equal(third.reason, `unit was already retried 2 times for commit ${SHA_A.slice(0, 8)}; the limit is 2`);
    assert.equal(r.fake.writes().length, 2);
  });

  it('does not use up the limit with dry-run requests', async () => {
    const dry = rig({ modes: 'dry-run' });
    for (let i = 0; i < 3; i++) assert.equal((await dry.request(88)).result, 'would');
    assert.equal(dry.fake.writes().length, 0);
    dry.h.modes.set('pipelines', 'live');
    assert.equal((await dry.request(88)).result, 'done');
    dry.state.jobs[500]!.push({ id: 90, name: 'unit', status: 'failed' });
    assert.equal((await dry.request(90)).result, 'done');
  });

  it('counts only done rows, so would rows leave the limit untouched', async () => {
    const r = rig();
    for (let i = 0; i < 3; i++) {
      r.h.store.actions.record({
        task: r.t.handle,
        action: 'retry_job',
        target: 'x',
        scope: `${SHA_A}:unit`,
        result: 'would',
      });
    }
    assert.equal((await r.request(88)).result, 'done');
    r.state.jobs[500]!.push({ id: 90, name: 'unit', status: 'failed' });
    assert.equal((await r.request(90)).result, 'done');
  });

  it('refuses a dry-run request past the limit', async () => {
    const r = rig();
    for (let i = 0; i < 2; i++) {
      r.h.store.actions.record({
        task: r.t.handle,
        action: 'retry_job',
        target: 'x',
        scope: `${SHA_A}:unit`,
        result: 'done',
      });
    }
    r.h.modes.set('pipelines', 'dry-run');
    const out = await r.request(88);
    assert.equal(out.result, 'refused');
    assert.match(out.reason ?? '', /already retried 2 times/);
  });

  it('reads the limit live from the job file on every check', async () => {
    let job = withLimit(1);
    const r = rig({ job: () => job });
    assert.equal((await r.request(88)).result, 'done');
    r.state.jobs[500]!.push({ id: 90, name: 'unit', status: 'failed' });
    assert.equal((await r.request(90)).result, 'refused');
    job = withLimit(2);
    assert.equal((await r.request(90)).result, 'done');
  });

  it('refuses the first retry when the limit is zero', async () => {
    const r = rig({ job: () => withLimit(0) });
    const out = await r.request(88);
    assert.equal(out.result, 'refused');
    assert.match(out.reason ?? '', /already retried 0 times.*the limit is 0/);
  });

  it('keeps the ceiling of two even when the job file says five', async () => {
    const r = rig({ job: () => withLimit(5) });
    assert.equal((await r.request(88)).result, 'done');
    r.state.jobs[500]!.push({ id: 90, name: 'unit', status: 'failed' });
    assert.equal((await r.request(90)).result, 'done');
    r.state.jobs[500]!.push({ id: 91, name: 'unit', status: 'failed' });
    assert.equal((await r.request(91)).result, 'refused');
  });

  it('counts each job name separately', async () => {
    const r = rig({ job: () => withLimit(1) });
    assert.equal((await r.request(88)).result, 'done');
    assert.equal((await r.request(89)).result, 'done');
  });

  it('counts each commit separately', async () => {
    const r = rig({ job: () => withLimit(1) });
    assert.equal((await r.request(88)).result, 'done');
    assert.equal((await r.request(99, r.t2, 'metarouter/ion!6')).result, 'done');
  });

  it('counts across tasks for a commit shared by two merge requests', async () => {
    const r = rig({ job: () => withLimit(1), headB: SHA_A });
    assert.equal((await r.request(88)).result, 'done');
    r.state.pipelines['metarouter/ion!6'] = [{ id: 500, sha: SHA_A, status: 'failed' }];
    r.state.mrs[1]!.sha = SHA_A;
    r.state.jobs[500]!.push({ id: 92, name: 'unit', status: 'failed' });
    const out = await r.request(92, r.t2, 'metarouter/ion!6');
    assert.equal(out.result, 'refused');
  });

  it('refuses a job from an older pipeline than the task head commit', async () => {
    const r = rig();
    r.state.pipelines[REF] = [
      { id: 400, sha: SHA_B, status: 'failed' },
      { id: 500, sha: SHA_A, status: 'failed' },
    ];
    r.state.jobs[400] = [{ id: 77, name: 'deploy-review-env', status: 'failed' }];
    const out = await r.request(77);
    assert.equal(out.result, 'refused');
    assert.equal(
      out.reason,
      `deploy-review-env is on commit ${SHA_B.slice(0, 8)}, not this task's pipeline commit ${SHA_A.slice(0, 8)}`,
    );
    assert.equal(r.fake.writes().length, 0);
  });

  it('retries a job on the merge commit of a merged-results task and refuses one on the head commit', async () => {
    const MERGE = 'd'.repeat(40);
    const r = rig({ promptA: JSON.stringify({ head_sha: SHA_A, pipeline_sha: MERGE }) });
    r.state.pipelines[REF] = [
      { id: 500, sha: SHA_A, status: 'failed' },
      { id: 501, sha: MERGE, status: 'failed', ref: 'refs/merge-requests/5/merge' },
    ];
    r.state.jobs[501] = [{ id: 95, name: 'unit', status: 'failed' }];
    const asMerged = (job: number) => r.request(job);
    const first = await asMerged(95);
    assert.equal(first.result, 'done', first.reason ?? '');
    const wrong = await asMerged(88);
    assert.equal(wrong.result, 'refused');
    assert.match(wrong.reason ?? '', /not this task's pipeline commit/);
  });

  it('refuses every retry when the task pipeline commit cannot be read', async () => {
    const r = rig({ headA: null });
    const out = await r.request(88);
    assert.equal(out.result, 'refused');
    assert.match(out.reason ?? '', /pipeline commit cannot be read/);
    assert.equal(r.fake.writes().length, 0);
  });

  it('does not count retries by tasks of other jobs', async () => {
    const r = rig({ job: () => withLimit(1) });
    const other = r.h.task('ad-hoc', REF);
    r.h.store.actions.record({
      task: other.handle,
      action: 'retry_job',
      target: 'x',
      scope: `${SHA_A}:unit`,
      result: 'done',
    });
    assert.equal((await r.request(88)).result, 'done');
  });
});

describe('pipelinesRetryCheck directly', () => {
  const env = (done: number) =>
    ({
      store: {
        actions: { count: () => done },
      },
      task: { name: 't', job: 'pipelines', prompt: JSON.stringify({ head_sha: SHA_A, pipeline_sha: SHA_A }) },
    }) as never;
  const prepared = (scope: string | null): PreparedAction => ({
    target: 't',
    scope,
    detail: null,
    perform: () => Promise.resolve(null),
  });
  const req = { action: 'retry_job', ref: REF } as never;

  it('refuses a null scope with a clear reason', async () => {
    const check = pipelinesRetryCheck(() => loadPipelinesJob());
    assert.equal(await check(req, prepared(null), env(0)), 'retry_job has no commit and job name to count against');
  });

  it('splits a job name containing a colon at the first colon', async () => {
    const check = pipelinesRetryCheck(() => loadPipelinesJob());
    assert.equal(
      await check(req, prepared(`${SHA_A}:test: unit`), env(2)),
      `test: unit was already retried 2 times for commit ${SHA_A.slice(0, 8)}; the limit is 2`,
    );
  });

  it('throws when the job has no good version', async () => {
    const check = pipelinesRetryCheck(() => null);
    await assert.rejects(
      Promise.resolve().then(() => check(req, prepared(`${SHA_A}:unit`), env(0))),
      JobSettingsMissingError,
    );
  });

  it('returns null below the limit', async () => {
    const check = pipelinesRetryCheck(() => loadPipelinesJob());
    assert.equal(await check(req, prepared(`${SHA_A}:unit`), env(1)), null);
  });
});

describe('retryLimit', () => {
  it('reads the shipped job file', () => {
    assert.equal(retryLimit(loadPipelinesJob()), 2);
    assert.equal(MAX_RETRIES_PER_COMMIT, 2);
  });

  it('follows a lower value and caps a higher one', () => {
    assert.equal(retryLimit(withLimit(1)), 1);
    assert.equal(retryLimit(withLimit(0)), 0);
    assert.equal(retryLimit(withLimit(9)), 2);
  });

  it('throws for a missing job', () => {
    assert.throws(() => retryLimit(null), JobSettingsMissingError);
  });
});
