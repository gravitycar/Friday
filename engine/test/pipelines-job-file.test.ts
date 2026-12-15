import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { parseJobFile } from '../src/jobs/job-file.js';
import { nextRunTimes } from '../src/jobs/schedule.js';
import { allowedPlaceholders, jobDefinition } from '../src/jobs/registry.js';
import { renderPrompt } from '../src/jobs/template.js';
import { PIPELINES_JOB_FILE, REPO_ROOT, loadPipelinesJob } from './support/pipelines.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

const FOLDER = path.join(REPO_ROOT, 'jobs', 'pipelines');
const LA = 'America/Los_Angeles';

describe('the shipped pipelines job file', () => {
  it('parses and ships in dry-run with the default schedule, model and budget', async () => {
    const text = await fs.readFile(PIPELINES_JOB_FILE, 'utf8');
    const result = parseJobFile('pipelines', text, { folder: FOLDER, file: PIPELINES_JOB_FILE });
    assert.ok(result.ok, JSON.stringify(result));
    const s = result.job.settings;
    assert.equal(s.name, 'Pipelines');
    assert.equal(s.enabled, true);
    assert.equal(s.mode, 'dry-run');
    assert.equal(s.schedule, '*/10 7-17 * * 1-5');
    assert.equal(s.timezone, LA);
    assert.equal(s.model, 'sonnet');
    assert.equal(s.budget_usd, 2);
    assert.equal(s.options['retry_limit'], 2);
  });

  it('holds only job.md and a playbooks folder with ion.md and roost.md', async () => {
    assert.deepEqual((await fs.readdir(FOLDER)).sort(), ['job.md', 'playbooks']);
    assert.deepEqual((await fs.readdir(path.join(FOLDER, 'playbooks'))).sort(), ['ion.md', 'roost.md']);
  });

  it('uses only placeholders that the pipelines job allows', () => {
    const job = loadPipelinesJob();
    const allowed = allowedPlaceholders(jobDefinition('pipelines'));
    assert.ok(job.placeholders.length > 0);
    for (const name of job.placeholders) assert.ok(allowed.has(name), name);
    for (const own of ['mr_url', 'head_sha', 'pipeline_sha', 'pipeline_url', 'repo_name', 'failed_jobs']) {
      assert.ok(job.placeholders.includes(own), own);
    }
  });

  it('rejects a retry limit above two', async () => {
    const text = (await fs.readFile(PIPELINES_JOB_FILE, 'utf8')).replace('retry_limit: 2', 'retry_limit: 3');
    const result = parseJobFile('pipelines', text, { folder: FOLDER, file: PIPELINES_JOB_FILE });
    assert.ok(!result.ok);
    assert.ok(result.problems.some((p) => /retry_limit/.test(`${p.field ?? ''} ${p.message}`)));
  });

  it('renders a prompt with the preamble, the playbook path and the finishing steps', () => {
    const job = loadPipelinesJob();
    const prompt = renderPrompt({
      job,
      taskName: 'Pipelines ion!5, failed unit',
      taskRef: 'metarouter/ion!5',
      mode: 'dry-run',
      jobDir: '/snap/job',
      values: {
        mr_url: 'https://gitlab.example.invalid/m/5',
        head_sha: 'a'.repeat(40),
        pipeline_sha: 'a'.repeat(40),
        pipeline_url: 'https://gitlab.example.invalid/p/100',
        repo_name: 'ion',
        failed_jobs: '- unit (stage test, job 88)',
      },
    });
    assert.match(prompt, /data to judge/);
    assert.match(prompt, /\/snap\/job\/playbooks\/ion\.md/);
    assert.match(prompt, /retry_job/);
    assert.match(prompt, /finish_task/);
    assert.match(prompt, /needs feedback/);
    assert.match(prompt, /at most 2 for one job on one commit/);
    assert.doesNotMatch(prompt, /\{\{/);
  });

  it('tells the agent to escalate code and unknown failures without a retry, with job, cause and evidence', () => {
    const body = loadPipelinesJob().template;
    assert.match(body, /Code or Unknown: do not retry it\. Escalate it\./);
    assert.match(body, /write its name, the cause in a few words, and the evidence/);
    assert.match(body, /When retry_job answers refused, escalate that job and include the reason/);
  });
});

describe('the shipped playbooks', () => {
  const files = ['ion.md', 'roost.md'];

  for (const file of files) {
    it(`${file} has no review-env rebuild step`, async () => {
      const text = await fs.readFile(path.join(FOLDER, 'playbooks', file), 'utf8');
      assert.doesNotMatch(text, /rebuild the review env/i);
      assert.doesNotMatch(text, /rebuild command/i);
      assert.doesNotMatch(text, /friday act/i);
      assert.doesNotMatch(text, /friday gl/i);
      assert.doesNotMatch(text, /screenshot/i);
      assert.doesNotMatch(text, /review_env_url|in your item/i);
      for (const line of text.split('\n').filter((l) => l.startsWith('|'))) {
        const cells = line.split('|').map((c) => c.trim());
        const action = cells[cells.length - 2] ?? '';
        assert.doesNotMatch(action, /^rebuild/i, line);
      }
    });
  }

  it('ion.md escalates a broken review env and tells the agent never to play the manual jobs', async () => {
    const text = await fs.readFile(path.join(FOLDER, 'playbooks', 'ion.md'), 'utf8');
    assert.match(text, /Friday cannot rebuild a review env/);
    assert.match(text, /Never retry or play the manual delete or deploy jobs/);
    assert.match(text, /Escalate: the review env needs a rebuild/);
  });

  it('roost.md points at the job prompt table and has no review environment', async () => {
    const text = await fs.readFile(path.join(FOLDER, 'playbooks', 'roost.md'), 'utf8');
    assert.match(text, /the general table in the Pipelines job prompt/);
    assert.doesNotMatch(text, /Pipeline Watch skill/);
    assert.match(text, /roost has no per-MR review environment/);
  });
});

describe('the pipelines schedule', () => {
  const next = (from: string, n = 3) => {
    const job = loadPipelinesJob();
    return nextRunTimes(job.settings.schedule ?? '', job.settings.timezone ?? '', new Date(from), n).map((d) =>
      d.toISOString(),
    );
  };

  it('runs every ten minutes from seven on a Monday morning, Pacific', () => {
    assert.deepEqual(next('2026-12-14T14:55:00.000Z'), [
      '2026-12-14T15:00:00.000Z',
      '2026-12-14T15:10:00.000Z',
      '2026-12-14T15:20:00.000Z',
    ]);
  });

  it('skips the weekend after Friday evening', () => {
    assert.deepEqual(next('2026-12-19T01:55:00.000Z', 1), ['2026-12-21T15:00:00.000Z']);
  });
});
