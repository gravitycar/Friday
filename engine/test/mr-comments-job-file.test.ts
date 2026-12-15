import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { parseJobFile } from '../src/jobs/job-file.js';
import { allowedPlaceholders, jobDefinition } from '../src/jobs/registry.js';
import { renderPrompt } from '../src/jobs/template.js';
import { MR_COMMENTS_JOB_FILE, REPO_ROOT, loadMrCommentsJob, sortValues } from './support/mr-comments.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

const render = (values: Record<string, string>): string =>
  renderPrompt({
    job: loadMrCommentsJob(),
    taskName: 'MR Comments ion!5, review threads',
    taskRef: 'metarouter/ion!5',
    mode: 'dry-run',
    jobDir: '/snap/job',
    values,
  });

describe('the shipped mr-comments job file', () => {
  it('parses and ships in dry-run with the planned schedule, model and budget', async () => {
    const text = await fs.readFile(MR_COMMENTS_JOB_FILE, 'utf8');
    const result = parseJobFile('mr-comments', text, {
      folder: path.dirname(MR_COMMENTS_JOB_FILE),
      file: MR_COMMENTS_JOB_FILE,
    });
    assert.ok(result.ok, JSON.stringify(result));
    const s = result.job.settings;
    assert.equal(s.mode, 'dry-run');
    assert.equal(s.enabled, true);
    assert.equal(s.schedule, '0 7-17 * * 1-5');
    assert.equal(s.timezone, 'America/Los_Angeles');
    assert.equal(s.model, 'opus');
    assert.equal(s.budget_usd, 5);
  });

  it('holds only job.md', async () => {
    assert.deepEqual(await fs.readdir(path.join(REPO_ROOT, 'jobs', 'mr-comments')), ['job.md']);
  });

  it('uses only placeholders the mr-comments job allows, and not job_dir', () => {
    const job = loadMrCommentsJob();
    const allowed = allowedPlaceholders(jobDefinition('mr-comments'));
    for (const name of job.placeholders) assert.ok(allowed.has(name), name);
    assert.ok(!job.placeholders.includes('job_dir'));
  });

  it('lists the eight placeholders, the body using all but the engine-only thread ids', () => {
    const def = jobDefinition('mr-comments');
    assert.equal(def.placeholders.length, 8);
    const job = loadMrCommentsJob();
    for (const p of def.placeholders.filter((x) => x.name !== 'thread_ids')) {
      assert.ok(job.placeholders.includes(p.name), p.name);
    }
  });

  it('lists the four outward actions and the two hosts', () => {
    const def = jobDefinition('mr-comments');
    assert.deepEqual([...def.outwardActions].sort(), [
      'award_emoji',
      'push_branch',
      'reply_to_thread',
      'resolve_thread',
    ]);
    assert.equal(def.defaultHost, 'mac');
    assert.deepEqual(Object.keys(def.hosts).sort(), ['bartleby', 'mac']);
  });

  it('renders the sort role with the actions and the data warning', () => {
    const prompt = render(sortValues(['aa']));
    for (const text of [
      'data to judge',
      'award_emoji',
      'resolve_thread',
      'reply_to_thread',
      'finish_task',
      'thumbsup',
    ]) {
      assert.ok(prompt.includes(text), text);
    }
    assert.match(prompt, /Your role in this run is: sort\./);
    assert.match(prompt, /Thread aa \(on src\/a\.ts line 1\)/);
    assert.match(prompt, /MR Comments ion!5|metarouter\/ion!5/);
  });

  it('renders the fix role with the plan, the push request and the report lines', () => {
    const prompt = render(
      sortValues(['aa'], { role: 'fix', fix_plan: 'Thread aa:\nRename x in src/a.ts; a.test.ts covers it.' }),
    );
    for (const text of ['push_branch', 'not fixed:', 'Rename x in src/a.ts', 'Your role in this run is: fix.']) {
      assert.ok(prompt.includes(text), text);
    }
  });

  it('forbids a close and never tells the agent to close, merge or approve', async () => {
    const body = await fs.readFile(MR_COMMENTS_JOB_FILE, 'utf8');
    assert.match(body, /Never merge, approve or close a merge request/);
    assert.doesNotMatch(body, /(?<!never |Never )\b(close|merge|approve) the merge request/i);
    assert.match(body, /Never reply to a thread you escalate/);
    assert.match(body, /never resolve a thread you only answered/);
  });
});
