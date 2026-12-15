import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { jobDefinition } from '../src/jobs/registry.js';
import { applyFindings } from '../src/scheduler/findings.js';
import { promptValues } from '../src/runs/prompt.js';
import {
  describeFailedJobs,
  failedJobs,
  failedHeadPipeline,
  pipelinesPrecheck,
} from '../src/jobs/pipelines/precheck.js';
import {
  ION,
  ROOST,
  SHA_A,
  SHA_B,
  loadPipelinesJob,
  pipelineGitLab,
  pipelinesCtx,
  type JobSpec,
  type PipelineGitLabSpec,
} from './support/pipelines.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

const REF = 'metarouter/ion!5';

const failing = (over: Partial<JobSpec> = {}): JobSpec => ({
  id: 88,
  name: 'unit',
  status: 'failed',
  failure_reason: 'script_failure',
  ...over,
});

function oneFailure(extra: PipelineGitLabSpec = {}): PipelineGitLabSpec {
  return {
    mrs: [{ iid: 5, sha: SHA_A, title: 'Add audit log' }],
    pipelines: { [REF]: [{ id: 100, sha: SHA_A, status: 'failed' }] },
    jobs: { 100: [failing()] },
    ...extra,
  };
}

async function scan(spec: PipelineGitLabSpec) {
  const g = pipelineGitLab(spec);
  const c = pipelinesCtx({ fake: g.fake });
  const result = await pipelinesPrecheck(c.ctx);
  return { ...g, ...c, result };
}

describe('pipelinesPrecheck findings', () => {
  it('finds a failed head pipeline and lists only the failed non-optional job', async () => {
    const { result } = await scan(
      oneFailure({
        jobs: { 100: [failing(), failing({ id: 89, name: 'lint-optional', allow_failure: true })] },
      }),
    );
    assert.equal(result.findings.length, 1);
    const f = result.findings[0];
    assert.ok(f);
    assert.equal(f.ref, REF);
    assert.equal(f.subject, 'failed unit');
    const jobs = f.values['failed_jobs'] ?? '';
    assert.match(
      jobs,
      /- unit \(stage test, job 88, GitLab failure reason: script_failure, retries already used for this commit: 0\)/,
    );
    assert.match(jobs, /log path: projects\/metarouter%2Fion\/jobs\/88\/trace/);
    assert.doesNotMatch(jobs, /lint-optional/);
    assert.equal(f.values['head_sha'], SHA_A);
    assert.equal(f.values['repo_name'], 'ion');
    assert.match(f.values['pipeline_url'] ?? '', /pipelines\/100$/);
    assert.match(f.values['mr_url'] ?? '', /merge_requests\/5$/);
  });

  it('counts a draft merge request', async () => {
    const { result } = await scan(oneFailure({ mrs: [{ iid: 5, sha: SHA_A, draft: true }] }));
    assert.equal(result.findings.length, 1);
  });

  it('ignores merge requests of other authors', async () => {
    const { result } = await scan(oneFailure({ mrs: [{ iid: 5, sha: SHA_A, author: 9 }] }));
    assert.equal(result.findings.length, 0);
  });

  it('ignores a failed pipeline on an older commit when the head pipeline passed', async () => {
    const { result } = await scan(
      oneFailure({
        pipelines: {
          [REF]: [
            { id: 100, sha: SHA_B, status: 'failed' },
            { id: 101, sha: SHA_A, status: 'success' },
          ],
        },
      }),
    );
    assert.equal(result.findings.length, 0);
  });

  it('ignores a merge request with no pipeline on its head commit', async () => {
    const { result } = await scan(oneFailure({ pipelines: { [REF]: [{ id: 100, sha: SHA_B, status: 'failed' }] } }));
    assert.equal(result.findings.length, 0);
  });

  it('uses the newest pipeline on the head commit', async () => {
    const { result } = await scan(
      oneFailure({
        pipelines: {
          [REF]: [
            { id: 100, sha: SHA_A, status: 'success' },
            { id: 102, sha: SHA_A, status: 'failed' },
          ],
        },
        jobs: { 102: [failing({ id: 120 })] },
      }),
    );
    assert.equal(result.findings.length, 1);
    assert.equal(result.findings[0]?.seen.value, `${SHA_A}:102:120`);
  });

  it('skips a running head pipeline, so a retry in flight opens nothing', async () => {
    const { result } = await scan(oneFailure({ pipelines: { [REF]: [{ id: 100, sha: SHA_A, status: 'running' }] } }));
    assert.equal(result.findings.length, 0);
  });

  it('follows the newest instance of a retried job', async () => {
    const { result } = await scan(
      oneFailure({
        jobs: {
          100: [
            failing({ id: 1 }),
            failing({ id: 2, status: 'success' }),
            failing({ id: 3, name: 'lint', failure_reason: 'script_failure' }),
          ],
        },
      }),
    );
    const f = result.findings[0];
    assert.ok(f);
    assert.equal(f.subject, 'failed lint');
    assert.doesNotMatch(f.values['failed_jobs'] ?? '', /job 1,|job 2,/);
  });

  it('reports a failed pipeline whose jobs all passed', async () => {
    const { result } = await scan(oneFailure({ jobs: { 100: [failing({ status: 'success' })] } }));
    const f = result.findings[0];
    assert.ok(f);
    assert.equal(f.subject, 'pipeline failed with no failed job listed');
    assert.match(f.values['failed_jobs'] ?? '', /GitLab names no failed job/);
    assert.match(
      f.values['failed_jobs'] ?? '',
      /Read projects\/metarouter%2Fion\/pipelines\/\d+\/bridges with gitlab_read\./,
    );
    assert.match(f.facts, /GitLab lists no failed job/);
    assert.ok(f.seen.value.endsWith(':none'));
  });

  it('sorts failed jobs by name and sorts job ids in the seen value', async () => {
    const { result } = await scan(
      oneFailure({ jobs: { 100: [failing({ id: 88 }), failing({ id: 77, name: 'build' })] } }),
    );
    const f = result.findings[0];
    assert.ok(f);
    assert.deepEqual(f.seen, { key: REF, value: `${SHA_A}:100:77,88` });
    assert.equal(f.subject, 'failed build, unit');
    const text = f.values['failed_jobs'] ?? '';
    assert.ok(text.indexOf('- build') < text.indexOf('- unit'));
  });

  it('finds a failed merged-results pipeline and keeps the head and pipeline commits apart', async () => {
    const MERGE = 'd'.repeat(40);
    const { result } = await scan(
      oneFailure({
        pipelines: { [REF]: [{ id: 100, sha: MERGE, status: 'failed', ref: 'refs/merge-requests/5/merge' }] },
        mrs: [{ iid: 5, sha: SHA_A, title: 'Add audit log', headPipeline: 100 }],
      }),
    );
    assert.equal(result.findings.length, 1);
    const f = result.findings[0];
    assert.ok(f);
    assert.equal(f.values['head_sha'], SHA_A);
    assert.equal(f.values['pipeline_sha'], MERGE);
    assert.deepEqual(f.seen, { key: REF, value: `${SHA_A}:100:88` });
  });

  it('counts retries against the pipeline commit of a merged-results pipeline', async () => {
    const MERGE = 'd'.repeat(40);
    const g = pipelineGitLab(
      oneFailure({
        pipelines: { [REF]: [{ id: 100, sha: MERGE, status: 'failed', ref: 'refs/merge-requests/5/merge' }] },
        mrs: [{ iid: 5, sha: SHA_A, title: 'Add audit log', headPipeline: 100 }],
      }),
    );
    const c = pipelinesCtx({ fake: g.fake });
    const task = c.store.tasks.create({
      job: 'pipelines',
      ref: 'metarouter/other!1',
      subject: 's',
      created_by: 'mike',
    });
    c.store.actions.record({
      task: task.handle,
      action: 'retry_job',
      target: 'x',
      scope: `${MERGE}:unit`,
      result: 'done',
    });
    const result = await pipelinesPrecheck(c.ctx);
    assert.match(result.findings[0]?.values['failed_jobs'] ?? '', /retries already used for this commit: 1/);
  });

  it('ignores a stale branch pipeline on an older commit', async () => {
    const { result } = await scan(
      oneFailure({
        pipelines: { [REF]: [{ id: 100, sha: SHA_B, status: 'failed' }] },
        mrs: [{ iid: 5, sha: SHA_A, title: 'Add audit log', headPipeline: 100 }],
      }),
    );
    assert.equal(result.findings.length, 0);
  });

  const withRef = (sha: string, ref: string) =>
    oneFailure({
      pipelines: { [REF]: [{ id: 100, sha, status: 'failed', ref }] },
      mrs: [{ iid: 5, sha: SHA_A, title: 'Add audit log', headPipeline: 100 }],
    });

  it('ignores a detached merge request pipeline on an old commit', async () => {
    const { result } = await scan(withRef(SHA_B, 'refs/merge-requests/5/head'));
    assert.equal(result.findings.length, 0);
  });

  it('finds a detached merge request pipeline on the head commit', async () => {
    const { result } = await scan(withRef(SHA_A, 'refs/merge-requests/5/head'));
    assert.equal(result.findings.length, 1);
  });

  it('finds a merge pipeline and a merge train pipeline on a merge commit', async () => {
    const MERGE = 'd'.repeat(40);
    for (const suffix of ['merge', 'train']) {
      const { result } = await scan(withRef(MERGE, `refs/merge-requests/5/${suffix}`));
      assert.equal(result.findings.length, 1, suffix);
      assert.equal(result.findings[0]?.values['pipeline_sha'], MERGE);
    }
  });

  it('ignores a merge pipeline that belongs to another merge request', async () => {
    const { result } = await scan(withRef('d'.repeat(40), 'refs/merge-requests/6/merge'));
    assert.equal(result.findings.length, 0);
  });

  it('ignores a merge request whose head pipeline is missing', async () => {
    const { result } = await scan(
      oneFailure({ mrs: [{ iid: 5, sha: SHA_A, title: 'Add audit log', headPipeline: null }] }),
    );
    assert.equal(result.findings.length, 0);
  });

  it('puts exactly the registry placeholders in the values', async () => {
    const { result } = await scan(oneFailure());
    const expected = jobDefinition('pipelines')
      .placeholders.map((p) => p.name)
      .sort();
    assert.ok(expected.includes('pipeline_sha'));
    assert.deepEqual(Object.keys(result.findings[0]?.values ?? {}).sort(), expected);
  });

  it('scans both repos in order', async () => {
    const { result } = await scan({
      mrs: [
        { project: ROOST, iid: 9, sha: SHA_B },
        { project: ION, iid: 5, sha: SHA_A },
      ],
      pipelines: {
        [REF]: [{ id: 100, sha: SHA_A, status: 'failed' }],
        'metarouter/roost!9': [{ id: 200, sha: SHA_B, status: 'failed' }],
      },
      jobs: { 100: [failing()], 200: [failing({ id: 90, name: 'lint' })] },
    });
    assert.deepEqual(
      result.findings.map((f) => f.ref),
      [REF, 'metarouter/roost!9'],
    );
  });

  it('scans the test-only repo when it is configured', async () => {
    const g = pipelineGitLab({
      mrs: [{ project: 'mike.andersen/friday-tests', iid: 2, sha: SHA_A }],
      pipelines: { 'mike.andersen/friday-tests!2': [{ id: 300, sha: SHA_A, status: 'failed' }] },
      jobs: { 300: [failing({ id: 91 })] },
    });
    const { ctx } = pipelinesCtx({
      fake: g.fake,
      repos: [{ project: 'mike.andersen/friday-tests', default_branch: 'main', test_only: true }],
    });
    const result = await pipelinesPrecheck(ctx);
    assert.equal(result.findings[0]?.ref, 'mike.andersen/friday-tests!2');
  });

  it('counts only done retries of the same commit and job name', async () => {
    const g = pipelineGitLab(oneFailure());
    const c = pipelinesCtx({ fake: g.fake });
    const t = c.store.tasks.create({ job: 'pipelines', ref: REF, subject: 'x', created_by: 'job' });
    const row = (result: 'done' | 'would', scope: string) =>
      c.store.actions.record({ task: t.handle, action: 'retry_job', target: 'x', scope, result });
    row('done', `${SHA_A}:unit`);
    row('done', `${SHA_A}:unit`);
    row('would', `${SHA_A}:unit`);
    row('done', `${SHA_A}:lint`);
    row('done', `${SHA_B}:unit`);
    const result = await pipelinesPrecheck(c.ctx);
    assert.match(result.findings[0]?.values['failed_jobs'] ?? '', /retries already used for this commit: 2\)/);
  });

  it('cuts a long failed-job list at 8000 characters with a visible line', async () => {
    const many = Array.from({ length: 60 }, (_, i) =>
      failing({ id: 500 + i, name: `job-${String(i).padStart(2, '0')}-${'x'.repeat(60)}` }),
    );
    const { result } = await scan(oneFailure({ jobs: { 100: many } }));
    const text = result.findings[0]?.values['failed_jobs'] ?? '';
    assert.ok(text.length <= 8000, String(text.length));
    assert.match(text, /\n- … and \d+ more failed jobs; read the pipeline's jobs with gitlab_read$/);
    const shown = (text.match(/log path:/g) ?? []).length;
    const more = Number(/and (\d+) more/.exec(text)?.[1]);
    assert.equal(shown + more, 60);
  });

  it('throws on an aborted signal before any GitLab call', async () => {
    const g = pipelineGitLab(oneFailure());
    const ac = new AbortController();
    ac.abort();
    const { ctx } = pipelinesCtx({ fake: g.fake, signal: ac.signal });
    await assert.rejects(pipelinesPrecheck(ctx));
    assert.equal(g.fake.calls.length, 0);
  });

  it('propagates a GitLab error from a later repo', async () => {
    const c = pipelinesCtx({
      fake: pipelineGitLab({
        ...oneFailure(),
        extraRoutes: [
          ['GET ^projects/metarouter%2Froost/merge_requests$', () => ({ status: 500, body: { message: 'boom' } })],
        ],
      }).fake,
    });
    await assert.rejects(pipelinesPrecheck(c.ctx));
  });
});

describe('describeFailedJobs and helpers', () => {
  const job = (id: number, name: string) => ({
    id,
    name,
    stage: 'test',
    status: 'failed',
    allow_failure: false,
    web_url: `https://x.invalid/${id}`,
    created_at: 'x',
  });

  it('says none given when GitLab sends no failure reason', () => {
    const text = describeFailedJobs(ION, [{ job: job(5, 'unit'), retriesUsed: 1 }], 100);
    assert.match(text, /failure reason: none given, retries already used for this commit: 1\)/);
    assert.match(text, /\n {2}page: https:\/\/x\.invalid\/5$/);
  });

  it('stays within 8000 characters and counts the jobs left out', () => {
    const lines = Array.from({ length: 200 }, (_, i) => ({ job: job(i + 1, `n${i}`), retriesUsed: 0 }));
    const text = describeFailedJobs(ION, lines, 100);
    assert.ok(text.length <= 8000);
    const shown = (text.match(/log path:/g) ?? []).length;
    assert.ok(shown > 0 && shown < 200);
    assert.ok(text.endsWith(`- … and ${200 - shown} more failed jobs; read the pipeline's jobs with gitlab_read`));
  });

  it('does not cut a list that fits', () => {
    const text = describeFailedJobs(ION, [{ job: job(1, 'a'), retriesUsed: 0 }], 100);
    assert.doesNotMatch(text, /more failed jobs/);
  });

  it('accepts a failed head pipeline and rejects null, non-failed and stale branch pipelines', () => {
    const detail = (head: { sha: string; status: string; ref: string } | null) =>
      ({
        sha: 'x',
        iid: 5,
        head_pipeline: head === null ? null : { id: 1, web_url: 'u', created_at: 'c', ...head },
      }) as never;
    assert.equal(failedHeadPipeline(detail(null)), null);
    assert.equal(failedHeadPipeline(detail({ sha: 'x', status: 'success', ref: 'b' })), null);
    assert.equal(failedHeadPipeline(detail({ sha: 'y', status: 'failed', ref: 'b' })), null);
    assert.equal(failedHeadPipeline(detail({ sha: 'x', status: 'failed', ref: 'b' }))?.id, 1);
    assert.equal(failedHeadPipeline(detail({ sha: 'y', status: 'failed', ref: 'refs/merge-requests/5/merge' }))?.id, 1);
    assert.equal(failedHeadPipeline(detail({ sha: 'y', status: 'failed', ref: 'refs/merge-requests/5/train' }))?.id, 1);
    assert.equal(failedHeadPipeline(detail({ sha: 'y', status: 'failed', ref: 'refs/merge-requests/5/head' })), null);
    assert.equal(failedHeadPipeline(detail({ sha: 'y', status: 'failed', ref: 'refs/merge-requests/6/merge' })), null);
    assert.equal(
      failedHeadPipeline(detail({ sha: 'y', status: 'failed', ref: 'refs/merge-requests/5/merge/x' })),
      null,
    );
  });

  it('keeps only the newest failed instance without allow_failure', () => {
    const j = (id: number, name: string, status: string, allow = false) => ({
      ...job(id, name),
      status,
      allow_failure: allow,
    });
    const out = failedJobs([j(1, 'a', 'failed'), j(2, 'a', 'success'), j(3, 'b', 'failed', true), j(4, 'c', 'failed')]);
    assert.deepEqual(
      out.map((x) => x.name),
      ['c'],
    );
  });
});

describe('pipelinesPrecheck through applyFindings', () => {
  async function cycle(g: ReturnType<typeof pipelineGitLab>, c: ReturnType<typeof pipelinesCtx>) {
    const { findings } = await pipelinesPrecheck(c.ctx);
    return applyFindings(c.store, loadPipelinesJob(), c.ctx.repos, findings);
  }

  it('opens one task and treats the same failure as unchanged next cycle', async () => {
    const g = pipelineGitLab(oneFailure());
    const c = pipelinesCtx({ fake: g.fake });
    const first = await cycle(g, c);
    assert.equal(first.recorded.length, 1);
    assert.equal(first.recorded[0]?.task.name, 'Pipelines ion!5, failed unit');
    const second = await cycle(g, c);
    assert.equal(second.recorded.length, 0);
    assert.equal(second.unchanged, 1);
    assert.equal(c.store.tasks.listOpen('pipelines').length, 1);
  });

  it('opens nothing new after a dry-run retry is recorded', async () => {
    const g = pipelineGitLab(oneFailure());
    const c = pipelinesCtx({ fake: g.fake });
    const first = await cycle(g, c);
    const handle = first.recorded[0]?.task.handle ?? '';
    c.store.actions.record({ task: handle, action: 'retry_job', target: 'x', scope: `${SHA_A}:unit`, result: 'would' });
    const second = await cycle(g, c);
    assert.equal(second.unchanged, 1);
    assert.equal(second.recorded.length, 0);
  });

  it('records the failure again when a retried job fails with a new id', async () => {
    const g = pipelineGitLab(oneFailure());
    const c = pipelinesCtx({ fake: g.fake });
    const first = await cycle(g, c);
    c.store.tasks.close(first.recorded[0]?.task.handle ?? '', 'done-auto');
    g.state.jobs[100] = [failing(), failing({ id: 90 })];
    const second = await cycle(g, c);
    assert.equal(second.recorded.length, 1);
    assert.equal(second.recorded[0]?.created, true);
    const task = second.recorded[0]?.task;
    assert.ok(task);
    assert.match(promptValues(task)['failed_jobs'] ?? '', /job 90/);
  });

  it('puts the new commit in the open task when the head moves and fails', async () => {
    const g = pipelineGitLab(oneFailure());
    const c = pipelinesCtx({ fake: g.fake });
    await cycle(g, c);
    g.state.mrs[0]!.sha = SHA_B;
    g.state.pipelines[REF] = [
      { id: 100, sha: SHA_A, status: 'failed' },
      { id: 110, sha: SHA_B, status: 'failed' },
    ];
    g.state.jobs[110] = [failing({ id: 140 })];
    const second = await cycle(g, c);
    assert.equal(second.recorded.length, 1);
    assert.equal(second.recorded[0]?.created, false);
    const open = c.store.tasks.listOpen('pipelines');
    assert.equal(open.length, 1);
    assert.equal(promptValues(open[0]!)['head_sha'], SHA_B);
  });
});

describe('stale task cleanup', () => {
  async function withOpenTask() {
    const g = pipelineGitLab(oneFailure());
    const c = pipelinesCtx({ fake: g.fake });
    const { findings } = await pipelinesPrecheck(c.ctx);
    const applied = applyFindings(c.store, c.ctx.job, c.ctx.repos, findings);
    const handle = applied.recorded[0]?.task.handle ?? '';
    return { g, c, handle };
  }

  function headMovesAndRuns(g: ReturnType<typeof pipelineGitLab>) {
    g.state.mrs[0]!.sha = SHA_B;
    g.state.pipelines[REF] = [
      { id: 100, sha: SHA_A, status: 'failed' },
      { id: 110, sha: SHA_B, status: 'running' },
    ];
  }

  it('closes a new task when the head moved and the new pipeline is running', async () => {
    const { g, c, handle } = await withOpenTask();
    headMovesAndRuns(g);
    await pipelinesPrecheck(c.ctx);
    const task = c.store.tasks.get(handle);
    assert.equal(task.status, 'done-auto');
    assert.match(task.notes, /moved to bbbbbbbb before a run started/);
  });

  it('closes a new task whose merge request is no longer open', async () => {
    const { g, c, handle } = await withOpenTask();
    g.state.mrs.length = 0;
    await pipelinesPrecheck(c.ctx);
    const task = c.store.tasks.get(handle);
    assert.equal(task.status, 'done-auto');
    assert.match(task.notes, /no longer open/);
  });

  it('keeps an escalated task', async () => {
    const { g, c, handle } = await withOpenTask();
    c.store.tasks.escalate(handle, 'unit failed');
    headMovesAndRuns(g);
    await pipelinesPrecheck(c.ctx);
    assert.equal(c.store.tasks.get(handle).status, 'needs feedback');
  });

  it('keeps a task in progress', async () => {
    const { g, c, handle } = await withOpenTask();
    c.store.tasks.markInProgress(handle);
    headMovesAndRuns(g);
    await pipelinesPrecheck(c.ctx);
    assert.equal(c.store.tasks.get(handle).status, 'in progress');
  });

  it('keeps a task whose head is unchanged', async () => {
    const { c, handle } = await withOpenTask();
    await pipelinesPrecheck(c.ctx);
    assert.equal(c.store.tasks.get(handle).status, 'new');
  });

  it('keeps a task whose stored values cannot be read', async () => {
    const { g, c } = await withOpenTask();
    const bad = c.store.tasks.create({
      job: 'pipelines',
      ref: 'metarouter/ion!6',
      subject: 'bad',
      prompt: 'not json',
      created_by: 'job',
    });
    g.state.mrs.push({ iid: 6, sha: SHA_B });
    await pipelinesPrecheck(c.ctx);
    assert.equal(c.store.tasks.get(bad.handle).status, 'new');
  });

  it('leaves tasks of repos that were not scanned alone', async () => {
    const { g, c, handle } = await withOpenTask();
    g.state.mrs.length = 0;
    const only = pipelinesCtx({
      fake: g.fake,
      store: c.store,
      repos: [{ project: ROOST, default_branch: 'master', test_only: false }],
    });
    await pipelinesPrecheck(only.ctx);
    assert.equal(c.store.tasks.get(handle).status, 'new');
  });

  it('closes nothing when a later repo errors', async () => {
    const { g, c, handle } = await withOpenTask();
    g.state.mrs.length = 0;
    const failing2 = pipelineGitLab({
      ...oneFailure(),
      mrs: [],
      extraRoutes: [
        ['GET ^projects/metarouter%2Froost/merge_requests$', () => ({ status: 500, body: { message: 'boom' } })],
      ],
    });
    const again = pipelinesCtx({ fake: failing2.fake, store: c.store });
    await assert.rejects(pipelinesPrecheck(again.ctx));
    assert.equal(c.store.tasks.get(handle).status, 'new');
  });
});
