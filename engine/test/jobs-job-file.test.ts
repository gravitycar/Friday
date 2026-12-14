import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { JOB_KEYS } from '../src/jobs/registry.js';
import {
  jobNextRuns,
  loadJob,
  parseJobFile,
  scanJobFolders,
  type JobFile,
  type JobLoadResult,
} from '../src/jobs/job-file.js';
import { makeCheckout, REVIEWS_JOB_MD } from './support/job-fixtures.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');
const PATHS = { folder: '/x/jobs/reviews', file: '/x/jobs/reviews/job.md' };

function reviews(text: string): JobLoadResult {
  return parseJobFile('reviews', text, PATHS);
}

function problemsOf(r: JobLoadResult): { file: string; field: string | null; line: number | null; message: string }[] {
  assert.ok(!r.ok, 'expected problems');
  return r.problems;
}

function swap(from: string, to: string, text = REVIEWS_JOB_MD): string {
  assert.ok(text.includes(from), from);
  return text.replace(from, to);
}

function okJob(r: JobLoadResult): JobFile {
  assert.ok(r.ok, JSON.stringify(r));
  return r.job;
}

describe('parseJobFile', () => {
  it('accepts a valid reviews file with defaults and placeholders in order of use', () => {
    const job = okJob(reviews(REVIEWS_JOB_MD));
    assert.equal(job.settings.options['review_effort'], 'high');
    assert.deepEqual(job.placeholders, ['mr_url', 'head_sha', 'last_reviewed_sha', 'task_name', 'mode']);
    assert.equal(job.relFile, 'jobs/reviews/job.md');
    assert.equal(job.settings.schedule, '*/30 7-17 * * 1-5');
    assert.equal(job.settings.timezone, 'America/Los_Angeles');
    assert.equal(job.settings.name, 'Reviews');
  });

  it('fills a missing options key with the default', () => {
    const job = okJob(reviews(swap('options: {review_effort: high}\n', '')));
    assert.equal(job.settings.options['review_effort'], 'high');
  });

  it('reads a block-style options map', () => {
    const job = okJob(reviews(swap('options: {review_effort: high}', 'options:\n  review_effort: low')));
    assert.equal(job.settings.options['review_effort'], 'low');
  });

  const permissionLines = [
    'profile: mac-reader',
    'allowed_tools: [Bash]',
    'outward_actions: [retry_job]',
    'commands: [rm]',
    'hooks: x',
    'mcp_servers: x',
  ];
  for (const line of permissionLines) {
    it(`refuses ${line.split(':')[0]} and says permissions live in engine code`, () => {
      const field = line.split(':')[0];
      const ps = problemsOf(reviews(swap('budget_usd: 5\n', `budget_usd: 5\n${line}\n`)));
      assert.equal(ps.length, 1);
      assert.equal(ps[0]?.field, field);
      assert.equal(ps[0]?.line, 10);
      assert.match(ps[0]?.message ?? '', new RegExp(`unknown field "${field}"`));
      assert.match(ps[0]?.message ?? '', /Permissions, actions and command lines are set in Friday's engine code/);
    });
  }

  it('refuses an unknown plain field without the permission sentence', () => {
    const ps = problemsOf(reviews(swap('budget_usd: 5\n', 'budget_usd: 5\ncolour: red\n')));
    assert.equal(ps[0]?.message, 'unknown field "colour".');
    assert.equal(ps[0]?.line, 10);
  });

  const cronCases: [string, boolean][] = [
    ['0 8 * * *', true],
    ['0 0 8 * * *', false],
    ['@daily', false],
    ['0 0 L * *', false],
    ['0 8 * * MON', false],
    ['0 0 31 2 *', false],
  ];
  for (const [cron, ok] of cronCases) {
    it(`${ok ? 'accepts' : 'refuses'} the schedule ${cron}`, () => {
      const r = reviews(swap('"*/30 7-17 * * 1-5"', `"${cron}"`));
      assert.equal(r.ok, ok);
      if (!r.ok) assert.equal(r.problems[0]?.field, 'schedule');
    });
  }

  it('says an impossible schedule never runs', () => {
    const ps = problemsOf(reviews(swap('"*/30 7-17 * * 1-5"', '"0 0 31 2 *"')));
    assert.match(ps[0]?.message ?? '', /this schedule never runs/);
  });

  it('prefixes a croner message with the field', () => {
    const ps = problemsOf(reviews(swap('"*/30 7-17 * * 1-5"', '"61 8 * * *"')));
    assert.match(ps[0]?.message ?? '', /^schedule: /);
  });

  const zones: [string, boolean][] = [
    ['America/Los_Angeles', true],
    ['UTC', true],
    ['Pacific', false],
    ['+01:00', false],
    ['Mars/Base', false],
  ];
  for (const [tz, ok] of zones) {
    it(`${ok ? 'accepts' : 'refuses'} the time zone ${tz}`, () => {
      const r = reviews(swap("'America/Los_Angeles'", `"${tz}"`));
      assert.equal(r.ok, ok);
      if (!r.ok)
        assert.match(
          r.problems[0]?.message ?? '',
          new RegExp(`timezone "${tz.replace('+', '\\+')}" is not a known time zone`),
        );
    });
  }

  const modelBudget: [string, string, boolean][] = [
    ['model: opus # best for review', 'model: gpt-5', false],
    ['budget_usd: 5', 'budget_usd: 0', false],
    ['budget_usd: 5', 'budget_usd: -1', false],
    ['budget_usd: 5', 'budget_usd: "5"', false],
    ['budget_usd: 5', 'budget_usd: .nan', false],
    ['budget_usd: 5', 'budget_usd: 0.5', true],
    ['mode: dry-run', 'mode: maybe', false],
    ['mode: dry-run', 'mode: live', true],
    ['enabled: true', 'enabled: yes', false],
    ['enabled: true', 'enabled: false', true],
    ['name: Reviews', 'name: ""', false],
    ['name: Reviews', `name: ${'x'.repeat(41)}`, false],
    ['name: Reviews', `name: ${'x'.repeat(40)}`, true],
  ];
  for (const [from, to, ok] of modelBudget) {
    it(`${ok ? 'accepts' : 'refuses'} "${to}"`, () => {
      assert.equal(reviews(swap(from, to)).ok, ok);
    });
  }

  it('refuses a missing required field', () => {
    const ps = problemsOf(reviews(swap('schedule: "*/30 7-17 * * 1-5" # weekdays\n', '')));
    assert.equal(ps[0]?.field, 'schedule');
    assert.match(ps[0]?.message ?? '', /required/);
  });

  it('refuses a repeated key at its second line', () => {
    const ps = problemsOf(reviews(swap('budget_usd: 5\n', 'budget_usd: 5\nmodel: haiku\n')));
    assert.equal(ps.length, 1);
    assert.equal(ps[0]?.line, 10);
  });

  it('refuses an unknown option', () => {
    const ps = problemsOf(reviews(swap('{review_effort: high}', '{effort: high}')));
    assert.match(ps[0]?.message ?? '', /unknown option "effort"/);
  });

  it('refuses an option outside its enum', () => {
    assert.equal(reviews(swap('review_effort: high', 'review_effort: huge')).ok, false);
  });

  it('checks the integer option range on pipelines', () => {
    const pipelines = (n: number): JobLoadResult =>
      parseJobFile(
        'pipelines',
        `---\nname: P\nenabled: true\nmode: dry-run\nschedule: "0 * * * *"\ntimezone: UTC\nmodel: opus\nbudget_usd: 2\noptions: {retry_limit: ${n}}\n---\nGo {{mr_url}}\n`,
        { folder: '/x/jobs/pipelines', file: '/x/jobs/pipelines/job.md' },
      );
    assert.equal(pipelines(3).ok, false);
    assert.equal(pipelines(-1).ok, false);
    assert.equal(okJob(pipelines(0)).settings.options['retry_limit'], 0);
    assert.equal(okJob(pipelines(2)).settings.options['retry_limit'], 2);
  });

  it('reports an undefined placeholder at its line in the file', () => {
    const text = swap('The head commit is', 'Issue {{mr_iid}}. The head commit is');
    const ps = problemsOf(reviews(text));
    assert.equal(ps.length, 1);
    assert.equal(ps[0]?.line, 14);
    assert.match(ps[0]?.message ?? '', /placeholder \{\{mr_iid\}\} is not defined for this job/);
  });

  it('refuses malformed placeholders', () => {
    for (const bad of ['{{ MR }}', 'a {{ lone', '{{mr-url}}']) {
      assert.equal(reviews(swap('Review {{mr_url}}.', `Review ${bad}.`)).ok, false, bad);
    }
  });

  it('refuses an empty prompt body', () => {
    const text = REVIEWS_JOB_MD.slice(0, REVIEWS_JOB_MD.indexOf('Review {{mr_url}}'));
    assert.match(problemsOf(reviews(text))[0]?.message ?? '', /prompt below the front matter is empty/);
  });

  it('refuses a file over the size limit', () => {
    const r = reviews(`${REVIEWS_JOB_MD}${'x'.repeat(1_048_576)}`);
    assert.match(problemsOf(r)[0]?.message ?? '', /larger than/);
  });

  it('reports every problem, sorted by line', () => {
    let text = swap('model: opus # best for review', 'model: gpt-5');
    text = swap('mode: dry-run', 'mode: maybe', text);
    text = swap('budget_usd: 5', 'budget_usd: 0', text);
    const ps = problemsOf(reviews(text));
    assert.deepEqual(
      ps.map((p) => p.field),
      ['mode', 'model', 'budget_usd'],
    );
    const lines = ps.map((p) => p.line ?? 0);
    assert.deepEqual(
      lines,
      [...lines].sort((a, b) => a - b),
    );
  });

  it('accepts the shipped ad-hoc file with null schedule fields', () => {
    const text = readFileSync(path.join(REPO_ROOT, 'jobs/ad-hoc/job.md'), 'utf8');
    const r = parseJobFile('ad-hoc', text, { folder: '/x/jobs/ad-hoc', file: '/x/jobs/ad-hoc/job.md' });
    const job = okJob(r);
    assert.equal(job.settings.enabled, null);
    assert.equal(job.settings.schedule, null);
    assert.equal(job.settings.timezone, null);
    assert.equal(job.settings.model, 'opus');
    assert.equal(job.settings.budget_usd, 5);
    assert.equal(job.settings.mode, 'dry-run');
  });

  it('refuses a schedule field on ad-hoc', () => {
    const text =
      '---\nname: A\nmode: dry-run\nmodel: opus\nbudget_usd: 5\nschedule: "0 8 * * *"\n---\n{{task_prompt}}\n';
    const ps = problemsOf(parseJobFile('ad-hoc', text, { folder: '/x', file: '/x/job.md' }));
    assert.match(ps[0]?.message ?? '', /ad-hoc has no schedule/);
    assert.equal(ps[0]?.line, 6);
  });
});

describe('loadJob and scanJobFolders', () => {
  it('loads a job from the checkout', async () => {
    const root = await makeCheckout({ 'jobs/reviews/job.md': REVIEWS_JOB_MD });
    const r = await loadJob(root, 'reviews');
    assert.equal(okJob(r).file, path.join(root, 'jobs/reviews/job.md'));
  });

  it('says job.md is missing when the folder or file is absent', async () => {
    const root = await makeCheckout({ 'jobs/reviews/skills/a.md': 'x' });
    for (const key of ['reviews', 'pipelines'] as const) {
      const ps = problemsOf(await loadJob(root, key));
      assert.deepEqual(ps, [{ file: `jobs/${key}/job.md`, field: null, line: null, message: 'job.md is missing' }]);
    }
  });

  it('refuses a file that is not UTF-8', async () => {
    const root = await makeCheckout({});
    await fs.mkdir(path.join(root, 'jobs/reviews'), { recursive: true });
    await fs.writeFile(path.join(root, 'jobs/reviews/job.md'), Buffer.from([0x2d, 0x2d, 0x2d, 0xff, 0xfe]));
    assert.match(problemsOf(await loadJob(root, 'reviews'))[0]?.message ?? '', /not valid UTF-8/);
  });

  it('refuses an entry that does not belong in a job folder', async () => {
    const root = await makeCheckout({
      'jobs/reviews/job.md': REVIEWS_JOB_MD,
      'jobs/reviews/hooks/pre.sh': 'x',
      'jobs/reviews/skills/a.md': 'x',
      'jobs/reviews/playbooks/b.md': 'x',
      'jobs/reviews/.DS_Store': 'x',
    });
    const ps = problemsOf(await loadJob(root, 'reviews'));
    assert.equal(ps.length, 1);
    assert.equal(ps[0]?.message, '"hooks" does not belong in a job folder; use skills/ or playbooks/');
  });

  it('keeps both the extra-entry and the file problems', async () => {
    const root = await makeCheckout({
      'jobs/reviews/job.md': swap('mode: dry-run', 'mode: maybe'),
      'jobs/reviews/settings.json': '{}',
    });
    assert.equal(problemsOf(await loadJob(root, 'reviews')).length, 2);
  });

  it('turns a permission field into one located problem', async () => {
    const root = await makeCheckout({
      'jobs/reviews/job.md': swap('budget_usd: 5\n', 'budget_usd: 5\nallowed_tools: [Bash]\n'),
    });
    const ps = problemsOf(await loadJob(root, 'reviews'));
    assert.equal(ps.length, 1);
    assert.equal(ps[0]?.file, 'jobs/reviews/job.md');
    assert.equal(ps[0]?.field, 'allowed_tools');
    assert.equal(ps[0]?.line, 10);
    assert.match(ps[0]?.message ?? '', /engine code, not in job\.md/);
  });

  it('scans every key, reports unknown folders and still loads the rest', async () => {
    const root = await makeCheckout({
      'jobs/reviews/job.md': REVIEWS_JOB_MD,
      'jobs/quick-wins/job.md': 'x',
      'jobs/.hidden/x': 'x',
      'jobs/README.md': 'x',
    });
    const scan = await scanJobFolders(root);
    assert.deepEqual([...scan.jobs.keys()], [...JOB_KEYS]);
    assert.equal(scan.jobs.get('reviews')?.ok, true);
    assert.equal(scan.jobs.get('pipelines')?.ok, false);
    assert.deepEqual(scan.unknown, [
      {
        file: 'jobs/quick-wins',
        field: null,
        line: null,
        message: 'unknown job "quick-wins"; jobs are defined in engine code',
      },
    ]);
  });

  it('reports every job missing when there is no jobs folder', async () => {
    const root = await makeCheckout({});
    const scan = await scanJobFolders(root);
    assert.equal(scan.unknown.length, 0);
    for (const key of JOB_KEYS)
      assert.equal(problemsOf(scan.jobs.get(key) as JobLoadResult)[0]?.message, 'job.md is missing');
  });
});

describe('jobNextRuns', () => {
  const after = new Date('2026-12-14T00:00:00Z');

  it('returns three runs for an enabled job', () => {
    const job = okJob(reviews(REVIEWS_JOB_MD));
    assert.equal(jobNextRuns(job.settings, after).length, 3);
    assert.equal(jobNextRuns(job.settings, after, 1)[0]?.toISOString(), '2026-12-14T15:00:00.000Z');
  });

  it('returns nothing when disabled', () => {
    const job = okJob(reviews(swap('enabled: true', 'enabled: false')));
    assert.deepEqual(jobNextRuns(job.settings, after), []);
  });

  it('returns nothing for an unscheduled job', () => {
    const text = '---\nname: A\nmode: dry-run\nmodel: opus\nbudget_usd: 5\n---\n{{task_prompt}}\n';
    const job = okJob(parseJobFile('ad-hoc', text, { folder: '/x', file: '/x/job.md' }));
    assert.deepEqual(jobNextRuns(job.settings, after), []);
  });
});
