import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { renderPrompt } from '../src/jobs/template.js';
import { promptValues } from '../src/runs/prompt.js';
import { pipelinesPrecheck } from '../src/jobs/pipelines/precheck.js';
import { pipelinesRetryCheck } from '../src/jobs/pipelines/retry-limit.js';
import { applyFindings } from '../src/scheduler/findings.js';
import { fakeClient } from './support/fake-gitlab.js';
import { testGate } from './support/gate.js';
import { SHA_A, loadPipelinesJob, pipelineRoutes, pipelinesCtx } from './support/pipelines.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

const REF = 'metarouter/ion!5';

function rig(jobName: string, trace: string, reason: string) {
  const job = loadPipelinesJob();
  const g = pipelineRoutes({
    mrs: [{ iid: 5, sha: SHA_A, title: 'Add audit log' }],
    pipelines: { [REF]: [{ id: 500, sha: SHA_A, status: 'failed' }] },
    jobs: { 500: [{ id: 88, name: jobName, status: 'failed', failure_reason: reason }] },
    traces: { 88: trace },
  });
  const h = testGate({
    routes: g.routes,
    modes: { pipelines: 'live' },
    checks: { pipelines: { retry_job: pipelinesRetryCheck(() => job) } },
  });
  const c = pipelinesCtx({ fake: h.fake, store: h.store, job });
  const round = async () => {
    const { findings } = await pipelinesPrecheck(c.ctx);
    const applied = applyFindings(h.store, job, c.ctx.repos, findings);
    return applied.recorded[0];
  };
  return { ...g, h, c, job, round };
}

function currentFailedId(state: ReturnType<typeof rig>['state']): number {
  const list = state.jobs[500] ?? [];
  return Math.max(...list.filter((j) => j.status === 'failed').map((j) => j.id));
}

describe('an infrastructure failure', () => {
  it('is retried at most twice for one commit', async () => {
    const r = rig('deploy-review-env', 'error: BackoffLimitExceeded', 'script_failure');
    const results: string[] = [];
    const used: (string | undefined)[] = [];
    for (let i = 0; i < 3; i++) {
      const recorded = await r.round();
      assert.ok(recorded, `round ${i + 1} opened a task`);
      used.push(
        /retries already used for this commit: (\d+)/.exec(promptValues(recorded.task)['failed_jobs'] ?? '')?.[1],
      );
      const run = r.h.store.runs.start({
        task: recorded.task.handle,
        host: 'mac',
        folder: '/tmp/x',
        job_commit: 'abcdef1',
        job_folder_dirty: false,
      });
      r.h.store.tasks.markInProgress(recorded.task.handle);
      const out = await r.h.gate.request(
        { task: recorded.task.handle, runId: run.id, origin: 'agent' },
        { action: 'retry_job', ref: REF, job: currentFailedId(r.state) },
      );
      results.push(out.result);
      r.h.store.tasks.close(recorded.task.handle, 'done-auto');
    }
    assert.deepEqual(results, ['done', 'done', 'refused']);
    assert.deepEqual(used, ['0', '1', '2']);
    assert.equal(r.h.fake.writes().length, 2);
    assert.equal(r.h.store.actions.count({ job: 'pipelines', action: 'retry_job', result: 'refused' }), 1);
  });
});

describe('a code failure', () => {
  it('is not retried and reaches Mike with the evidence', async () => {
    const trace = 'FAIL audit.test.ts\n  expected 3, got 2\n';
    const r = rig('unit', trace, 'script_failure');
    const recorded = await r.round();
    assert.ok(recorded);
    const values = promptValues(recorded.task);
    const logPath = /log path: (\S+)/.exec(values['failed_jobs'] ?? '')?.[1];
    assert.equal(logPath, 'projects/metarouter%2Fion/jobs/88/trace');
    const log = await fakeClient(r.h.fake)
      .reader()
      .getText(logPath ?? '');
    assert.equal(log, trace);

    r.h.store.tasks.markInProgress(recorded.task.handle);
    r.h.store.tasks.escalate(recorded.task.handle, 'unit: expected 3, got 2 in audit.test.ts');

    assert.equal(r.h.fake.writes().length, 0);
    const mine = r.h.store.tasks.listNeedsMe();
    assert.equal(mine.length, 1);
    assert.equal(mine[0]?.status, 'needs feedback');
    assert.match(mine[0]?.notes ?? '', /expected 3, got 2/);
  });

  it('is handed an agent prompt that says to escalate without a retry', async () => {
    const r = rig('unit', 'x', 'script_failure');
    const recorded = await r.round();
    assert.ok(recorded);
    const prompt = renderPrompt({
      job: r.job,
      taskName: recorded.task.name,
      taskRef: recorded.task.ref,
      mode: 'dry-run',
      jobDir: '/snap/job',
      values: promptValues(recorded.task),
    });
    assert.match(prompt, /Code or Unknown: do not retry it\. Escalate it\./);
    assert.match(prompt, /- unit \(stage test, job 88/);
    assert.match(prompt, /\/snap\/job\/playbooks\/ion\.md/);
  });
});
