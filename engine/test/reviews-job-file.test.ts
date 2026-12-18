import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { parseJobFile } from '../src/jobs/job-file.js';
import { allowedPlaceholders, jobDefinition } from '../src/jobs/registry.js';
import { renderPrompt } from '../src/jobs/template.js';
import { expandCommandLines, SAFE_TOKEN } from '../src/permissions/command-lines.js';
import { REPO_ROOT, REVIEWS_JOB_FILE, loadShippedReviewsJob } from './support/reviews.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

describe('the shipped reviews job file', () => {
  it('parses and ships in dry-run with the planned schedule, model and budget', async () => {
    const text = await fs.readFile(REVIEWS_JOB_FILE, 'utf8');
    const result = parseJobFile('reviews', text, { folder: path.dirname(REVIEWS_JOB_FILE), file: REVIEWS_JOB_FILE });
    assert.ok(result.ok, JSON.stringify(result));
    const s = result.job.settings;
    assert.equal(s.mode, 'dry-run');
    assert.equal(s.schedule, '*/30 7-17 * * 1-5');
    assert.equal(s.timezone, 'America/Los_Angeles');
    assert.equal(s.model, 'opus');
    assert.equal(s.budget_usd, 5);
    assert.equal(s.options['review_effort'], 'high');
  });

  it('holds only job.md', async () => {
    assert.deepEqual(await fs.readdir(path.join(REPO_ROOT, 'jobs', 'reviews')), ['job.md']);
  });

  it('uses only placeholders the reviews job allows', () => {
    const job = loadShippedReviewsJob();
    const allowed = allowedPlaceholders(jobDefinition('reviews'));
    for (const name of job.placeholders) assert.ok(allowed.has(name), name);
    assert.ok(!job.placeholders.includes('job_dir'));
  });

  it('renders the prompt with the commands, the actions and the verdict lines', () => {
    const job = loadShippedReviewsJob();
    const prompt = renderPrompt({
      job,
      taskName: 'Review ion!5, x',
      taskRef: 'metarouter/ion!5',
      mode: 'dry-run',
      jobDir: '/snap/job',
      values: {
        mr_url: 'https://x/5',
        head_sha: 'a'.repeat(40),
        last_reviewed_sha: 'none',
        base_sha: 'b'.repeat(40),
        target_branch: 'master',
        review_scope: 'full',
        review_commands: '       python3 /s/scripts/review_diff.py --repo-path . --mr 5',
      },
    });
    for (const text of [
      'data to judge',
      'post_review_note',
      'post_mr_comment',
      'finish_task',
      'Verdict: ready for approval',
      "Verdict: waiting on other reviewers' comments",
      'Judge the other reviewers',
      'If the scope is comments',
      'python3 /s/scripts/review_diff.py',
      `high ${'b'.repeat(40)}...HEAD`,
    ])
      assert.ok(prompt.includes(text), text);
  });

  it('expands the four command lines with safe tokens and no wildcard', () => {
    const lines = expandCommandLines(jobDefinition('reviews').hosts.mac?.commandLines ?? [], {
      skill_dir: '/w/snap/skills/code-reviewer-metarouter',
      mr_iid: '5',
    });
    assert.equal(lines.length, 4);
    for (const line of lines) {
      assert.ok(!line.includes('*'));
      for (const token of line.split(' ')) assert.ok(SAFE_TOKEN.test(token), token);
    }
  });
});
