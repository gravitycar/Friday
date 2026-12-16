import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { parseJobFile } from '../src/jobs/job-file.js';
import { allowedPlaceholders, jobDefinition } from '../src/jobs/registry.js';
import { renderPrompt } from '../src/jobs/template.js';
import { PRECHECKS } from '../src/scheduler/prechecks.js';
import { rebasesPrecheck } from '../src/jobs/rebases/precheck.js';
import { REBASES_JOB_FILE, loadRebasesJob } from './support/rebases.js';
import { REPO_ROOT } from './support/mr-comments.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

const values = {
  mr_url: 'https://gitlab.example.invalid/metarouter/ion/-/merge_requests/5',
  source_branch: 'feat',
  target_branch: 'master',
  last_seen_sha: 'a'.repeat(40),
};

const render = () =>
  renderPrompt({
    job: loadRebasesJob(),
    taskName: 'Resolve conflict ion!5, onto master',
    taskRef: 'metarouter/ion!5',
    mode: 'dry-run',
    jobDir: '/snap/job',
    values,
  });

describe('the shipped rebases job file', () => {
  it('parses and ships in dry-run on the planned schedule, model and budget', async () => {
    const text = await fs.readFile(REBASES_JOB_FILE, 'utf8');
    const result = parseJobFile('rebases', text, {
      folder: path.dirname(REBASES_JOB_FILE),
      file: REBASES_JOB_FILE,
    });
    assert.ok(result.ok, JSON.stringify(result));
    const s = result.job.settings;
    assert.equal(s.mode, 'dry-run');
    assert.equal(s.enabled, true);
    assert.equal(s.schedule, '0 8 * * 1-5');
    assert.equal(s.timezone, 'America/Los_Angeles');
    assert.equal(s.model, 'sonnet');
    assert.equal(s.budget_usd, 5);
  });

  it('holds only job.md', async () => {
    assert.deepEqual(await fs.readdir(path.join(REPO_ROOT, 'jobs', 'rebases')), ['job.md']);
  });

  it('uses only placeholders the rebases job allows, and not job_dir', () => {
    const job = loadRebasesJob();
    const allowed = allowedPlaceholders(jobDefinition('rebases'));
    for (const name of job.placeholders) assert.ok(allowed.has(name), name);
    assert.ok(!job.placeholders.includes('job_dir'));
  });

  it('uses all four registry placeholders', () => {
    const job = loadRebasesJob();
    for (const p of jobDefinition('rebases').placeholders) assert.ok(job.placeholders.includes(p.name), p.name);
  });

  it('renders with the child values and carries the conflict instructions', () => {
    const text = render();
    for (const needle of [
      'data to judge',
      'git rebase --abort',
      '--no-edit',
      'force_push_branch',
      'needs feedback',
      'done-auto',
      values.last_seen_sha,
      'feat',
    ]) {
      assert.ok(text.includes(needle), needle);
    }
    assert.ok(!text.includes('{{'));
  });

  it('finishes done-auto with no actions when the branch already contains the target', () => {
    const text = render();
    assert.match(text, /merge-base --is-ancestor origin\/master HEAD/);
    assert.match(text, /nothing needs rebasing/);
    assert.match(text, /finish with status "done-auto"/);
    assert.match(text, /request no actions/);
  });

  it('forbids merging, approving and closing', () => {
    assert.match(render(), /Never merge, approve or close a merge request/);
  });

  it('is wired as the rebases precheck and allows only the two rebase actions', () => {
    assert.equal(PRECHECKS.rebases, rebasesPrecheck);
    assert.deepEqual([...jobDefinition('rebases').outwardActions].sort(), ['force_push_branch', 'rebase_mr']);
    assert.equal(jobDefinition('rebases').precheck, 'rebases');
  });
});
