import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, it } from 'node:test';
import type { ItemAction, TaskRow } from '../src/api/contract.js';
import {
  actionsFor,
  handledRange,
  notesFirstLine,
  refUrl,
  RUN_OUTCOME_TEXT,
  toRunSummary,
  TRIM_MARKER,
} from '../src/api/views.js';
import type { RunOutcome, RunRecord, TaskRecord } from '../src/store/index.js';
import { loadFixtures } from './support/contract-fixtures.js';

const OUTCOMES: RunOutcome[] = [
  'reported',
  'no_report',
  'budget_cap',
  'usage_limit',
  'stopped',
  'interrupted',
  'failed',
];

function task(over: Partial<TaskRecord> = {}): TaskRecord {
  return {
    handle: 'tk_abcdefghijklmnop',
    name: 'Reviews ion!1, x',
    job: 'reviews',
    ref: 'metarouter/ion!1',
    parent_handle: null,
    status: 'new',
    description: '',
    notes: '',
    prompt: '',
    created_by: 'job',
    approved: true,
    run_host: null,
    cost_usd: 0,
    created_at: '2026-12-14T16:00:00.000Z',
    updated_at: '2026-12-14T16:00:00.000Z',
    closed_at: null,
    ...over,
  };
}

const facts = { awaiting: false, openChildren: false, hasSession: false, refUrl: null as string | null };
const URL_ = 'https://gitlab.com/metarouter/ion/-/merge_requests/1';

describe('actionsFor', () => {
  const rows: [string, TaskRecord, Partial<typeof facts>, ItemAction[]][] = [
    [
      'an awaiting agent task',
      task({ created_by: 'agent', approved: false }),
      { awaiting: true },
      ['approve', 'dismiss'],
    ],
    [
      'an awaiting agent task with a link and a session',
      task({ created_by: 'agent' }),
      { awaiting: true, refUrl: URL_, hasSession: true },
      ['approve', 'dismiss', 'open', 'resume'],
    ],
    ['an escalated task', task({ status: 'needs feedback' }), {}, ['done', 'dismiss']],
    [
      'an escalated task with a link and session',
      task({ status: 'needs feedback' }),
      { refUrl: URL_, hasSession: true },
      ['done', 'dismiss', 'open', 'resume'],
    ],
    ['an escalated parent with open children', task({ status: 'needs feedback' }), { openChildren: true }, ['dismiss']],
    [
      'a handled task with a link and session',
      task({ status: 'done-auto' }),
      { refUrl: URL_, hasSession: true },
      ['open', 'resume'],
    ],
    ['a handled task with nothing', task({ status: 'done-auto' }), {}, []],
    ['a running task', task({ status: 'in progress' }), { hasSession: true }, ['resume']],
    ['a new job task', task(), { refUrl: URL_ }, ['open']],
    ['a cancelled task', task({ status: 'cancelled' }), { refUrl: URL_ }, ['open']],
  ];
  for (const [name, t, f, expected] of rows) {
    it(`offers ${JSON.stringify(expected)} for ${name}`, () => {
      assert.deepEqual(actionsFor(t, { ...facts, ...f }), expected);
    });
  }

  it('matches every task row in the contract fixtures', () => {
    const mismatched: string[] = [];
    let checked = 0;
    for (const fx of loadFixtures()) {
      if (!fx.response.ok || fx.method.startsWith('mcp.')) continue;
      const result = fx.response.result as Record<string, unknown>;
      const rows: TaskRow[] = [];
      if (Array.isArray(result['items'])) rows.push(...(result['items'] as TaskRow[]));
      if (typeof result['task'] === 'object' && result['task'] !== null) rows.push(result['task'] as TaskRow);
      if (typeof result['handle'] === 'string' && Array.isArray(result['actions'])) {
        rows.push(result as unknown as TaskRow);
      }
      for (const row of rows) {
        const openChildren = !row.actions.includes('done') && row.status === 'needs feedback' && !row.awaiting_approval;
        const t = task({ status: row.status, created_by: row.created_by, approved: !row.awaiting_approval });
        const computed = actionsFor(t, {
          awaiting: row.awaiting_approval,
          openChildren,
          hasSession: row.actions.includes('resume'),
          refUrl: refUrl(row.ref, '/Users/mike/projects/Friday'),
        });
        checked++;
        if (row.ref_url !== refUrl(row.ref, '/Users/mike/projects/Friday'))
          mismatched.push(`${fx.file} ${row.handle} ref_url`);
        if (JSON.stringify(computed) !== JSON.stringify(row.actions)) mismatched.push(`${fx.file} ${row.handle}`);
      }
    }
    assert.ok(checked >= 8);
    assert.deepEqual(mismatched, []);
  });
});

describe('refUrl', () => {
  const checkout = '/Users/mike/projects/Friday';
  const cases: [string, string | null][] = [
    ['metarouter/ion!4657', 'https://gitlab.com/metarouter/ion/-/merge_requests/4657'],
    ['a/b/c!7', 'https://gitlab.com/a/b/c/-/merge_requests/7'],
    ['sc-47293', 'https://app.shortcut.com/metarouter/story/47293'],
    ['jobs/reviews/job.md', pathToFileURL(path.join(checkout, 'jobs/reviews/job.md')).href],
    ['jobs/reviews', pathToFileURL(path.join(checkout, 'jobs/reviews')).href],
    ['../etc', null],
    ['jobs/../../etc/passwd', null],
    ['jobs/a b/job.md', null],
    ['misc', null],
    ['adhoc-1', null],
    ['sc-abc', null],
  ];
  for (const [ref, expected] of cases) {
    it(`maps ${ref} to ${String(expected)}`, () => {
      assert.equal(refUrl(ref, checkout), expected);
    });
  }

  it('gives no file link without a checkout', () => {
    assert.equal(refUrl('jobs/reviews/job.md', null), null);
    assert.equal(refUrl('sc-1', null), 'https://app.shortcut.com/metarouter/story/1');
  });
});

describe('notesFirstLine', () => {
  it('is empty for empty notes', () => {
    assert.equal(notesFirstLine(''), '');
    assert.equal(notesFirstLine('\n  \n'), '');
  });

  it('skips the trim marker and blank lines and trims the line', () => {
    assert.equal(notesFirstLine(`${TRIM_MARKER}\n\n  Second line  \nthird`), 'Second line');
    assert.equal(notesFirstLine(`\n\nfirst`), 'first');
    assert.equal(notesFirstLine(TRIM_MARKER), '');
  });

  it('cuts a 300 character line to 200 ending in an ellipsis', () => {
    const out = notesFirstLine('a'.repeat(300));
    assert.equal([...out].length, 200);
    assert.ok(out.endsWith('…'));
    assert.equal(out, `${'a'.repeat(199)}…`);
  });

  it('keeps a line of exactly 200 characters whole', () => {
    assert.equal(notesFirstLine('b'.repeat(200)), 'b'.repeat(200));
  });

  it('counts characters, not UTF-16 units', () => {
    const out = notesFirstLine('😀'.repeat(250));
    assert.equal([...out].length, 200);
  });
});

describe('RUN_OUTCOME_TEXT and toRunSummary', () => {
  it('has text for every outcome and no extras', () => {
    assert.deepEqual(Object.keys(RUN_OUTCOME_TEXT).sort(), [...OUTCOMES].sort());
    for (const o of OUTCOMES) assert.ok(RUN_OUTCOME_TEXT[o] !== '');
  });

  const run = (over: Partial<RunRecord>): RunRecord => ({
    id: 1,
    task_handle: 'tk_abcdefghijklmnop',
    host: 'mac',
    folder: '/x',
    session_id: null,
    started_at: '2026-12-14T16:00:00.000Z',
    ended_at: '2026-12-14T16:05:00.000Z',
    cost_usd: 1.25,
    outcome: 'reported',
    outcome_detail: null,
    job_commit: 'abcdef0123',
    job_folder_dirty: false,
    is_retry: false,
    run_key: null,
    pid: null,
    ...over,
  });

  it('shows no outcome for an open run and appends a detail when there is one', () => {
    assert.equal(toRunSummary(run({ outcome: null, ended_at: null })).outcome, null);
    assert.equal(toRunSummary(run({ outcome: 'failed', outcome_detail: 'exit 1' })).outcome, 'Failed: exit 1');
    assert.equal(toRunSummary(run({ outcome: 'failed', outcome_detail: '' })).outcome, 'Failed');
    assert.equal(toRunSummary(run({})).cost_usd, 1.25);
  });

  it('does not expose the folder or session of a run', () => {
    const keys = Object.keys(toRunSummary(run({ session_id: 'secret-session-id' })));
    assert.ok(!keys.includes('folder') && !keys.includes('session_id'));
  });
});

describe('handledRange', () => {
  const now = new Date('2026-12-14T16:00:00.000Z');

  it('defaults to the 7 days before now', () => {
    assert.deepEqual(handledRange({}, now), {
      from: '2026-12-07T16:00:00.000Z',
      to: '2026-12-14T16:00:00.000Z',
      search: null,
    });
  });

  it('counts the default 7 days back from an explicit end', () => {
    assert.equal(handledRange({ to: '2026-12-10T00:00:00.000Z' }, now).from, '2026-12-03T00:00:00.000Z');
  });

  it('refuses an empty or reversed range', () => {
    for (const q of [
      { from: '2026-12-10T00:00:00.000Z', to: '2026-12-10T00:00:00.000Z' },
      { from: '2026-12-11T00:00:00.000Z', to: '2026-12-10T00:00:00.000Z' },
      { from: '2026-12-15T00:00:00.000Z' },
    ]) {
      assert.throws(() => handledRange(q, now), /start of the range/);
    }
  });
});
