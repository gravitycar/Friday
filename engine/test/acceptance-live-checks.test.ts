import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { WAITING_NOTE } from '../src/bartleby/host.js';
import { GENERATED_NOTE_LINE } from '../src/actions/generated-note.js';
import { dbPath } from '../src/paths.js';
import { FIXTURE_PROJECT, mrRef, projectPath } from '../scripts/friday-tests/config.js';
import { SCENARIOS } from '../scripts/friday-tests/scenarios.js';
import type { SeededMr } from '../scripts/friday-tests/seed.js';
import {
  findSessionFile,
  PREFIX,
  isLgtmSummary,
  reviewTranscriptProblems,
  reviewersThatRan,
  sqliteEngineReader,
  verifyCommentSorting,
  verifyConflictRebase,
  verifyFix,
  verifyPipeline,
  verifyResumeReleased,
  verifyResumeWait,
  verifyReview,
  type ActionFact,
  type CheckDeps,
  type EngineReader,
  type RunFact,
  type TaskFact,
} from '../scripts/acceptance/live-checks.js';
import type { CheckResult } from '../scripts/acceptance/report.js';
import { toolResult, toolUse, makeSession } from './support/acceptance.js';
import { FakeBartlebyRemote } from './support/fake-bartleby.js';
import { openStore } from '../src/store/index.js';
import { restoreRoot, tempRoot } from './support/temp-root.js';
import type { FixtureApi } from '../scripts/friday-tests/api.js';

afterEach(() => restoreRoot());

const ME = 7;
const SINCE = new Date('2026-12-15T10:00:00Z');
const AFTER = '2026-12-15T10:30:00Z';
const BEFORE = '2026-12-15T09:00:00Z';
const P = projectPath();
const mrPath = (iid: number): string => `${P}/merge_requests/${iid}`;

const seed = (scenario: SeededMr['scenario'], iid: number, head: string): SeededMr => ({
  scenario,
  ref: mrRef(iid),
  iid,
  url: `https://gitlab.example/${iid}`,
  branch: `fx/${scenario}`,
  target: 'main',
  head,
});

const SEED: SeededMr[] = [
  seed('review-target', 1, 'r'.repeat(40)),
  seed('comment-sorting', 2, 'c'.repeat(40)),
  seed('behind-only', 3, 'b'.repeat(40)),
  seed('conflict', 4, 'f'.repeat(40)),
  seed('failing-pipeline', 5, 'p'.repeat(40)),
];
const byScenario = (s: SeededMr['scenario']): SeededMr => SEED.find((m) => m.scenario === s) as SeededMr;

type Routes = Record<string, unknown>;

function fakeApi(routes: Routes): FixtureApi & { paths: string[] } {
  const paths: string[] = [];
  const find = (p: string): unknown => {
    paths.push(p);
    if (!(p in routes)) throw new Error(`no fake route for ${p}`);
    return routes[p];
  };
  return {
    paths,
    get: <T>(p: string) => Promise.resolve(find(p) as T),
    getAll: <T>(p: string) => Promise.resolve(find(p) as T[]),
    send: () => Promise.reject(new Error('the live checks never write')),
  };
}

function engineOf(tasks: Record<string, TaskFact[]>): EngineReader {
  return { tasks: (job, ref) => tasks[`${job}|${ref}`] ?? [] };
}

const task = (over: Partial<TaskFact> = {}): TaskFact => ({
  handle: 'tk_aaaaaaaaaaaaaaaa',
  job: 'reviews',
  ref: 'r',
  parent_handle: null,
  status: 'done',
  notes: '',
  created_at: AFTER,
  closed_at: null,
  runs: [],
  actions: [],
  ...over,
});
const action = (a: string, result = 'done', over: Partial<ActionFact> = {}): ActionFact => ({
  at: AFTER,
  action: a,
  target: 't',
  result,
  reason: null,
  detail: null,
  ...over,
});
const run = (over: Partial<RunFact> = {}): RunFact => ({
  host: 'mac',
  started_at: AFTER,
  ended_at: AFTER,
  outcome: 'reported',
  session_id: null,
  folder: '/f',
  ...over,
});

const note = (id: number, over: Record<string, unknown> = {}) => ({
  id,
  system: false,
  author: { id: ME },
  body: `${GENERATED_NOTE_LINE}\nbody`,
  created_at: AFTER,
  type: null,
  ...over,
});

function deps(routes: Routes, tasks: Record<string, TaskFact[]>, extra: Partial<CheckDeps> = {}): CheckDeps {
  return {
    api: fakeApi(routes),
    engine: engineOf(tasks),
    seed: SEED,
    meId: ME,
    since: SINCE,
    session: makeSession(),
    ...extra,
  };
}

function sessionFile(calls: string[]): string {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-acc-sess-')), 's.jsonl');
  fs.writeFileSync(file, `${calls.join('\n')}\n`);
  return file;
}

function goodReviewSession(): string {
  return sessionFile([
    toolUse('s1', 'Skill', { skill: 'code-review', args: 'main abc1234...HEAD' }),
    toolResult('s1', 'ok'),
    toolUse('c1', 'Bash', { command: 'python3 /x/codex_review.py main', timeout: 1_200_000 }),
    toolResult('c1', 'review text'),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Review posted.' }] } }),
  ]);
}

const reviewRoutes = (over: { discussions?: unknown[]; approved?: unknown[] } = {}): Routes => ({
  [`${mrPath(1)}/discussions`]: over.discussions ?? [
    { id: 'd1', individual_note: false, notes: [note(1, { type: 'DiffNote', position: { new_line: 3 } })] },
    { id: 'd2', individual_note: true, notes: [note(2)] },
  ],
  [`${mrPath(1)}/approvals`]: { approved_by: over.approved ?? [] },
});

const reviewTasks = (): Record<string, TaskFact[]> => ({
  [`reviews|${mrRef(1)}`]: [
    task({
      actions: [action('post_review_note'), action('post_mr_comment')],
      runs: [run({ session_id: 'sess-12345678' })],
    }),
  ],
});

async function review(routes: Routes, tasks: Record<string, TaskFact[]>, file: string | null = goodReviewSession()) {
  return verifyReview(deps(routes, tasks, { findSession: () => Promise.resolve(file) }));
}

describe('verifyReview', () => {
  it('passes with inline and summary notes carrying the line, no approval and the reviewer tools run', async () => {
    const r = await review(reviewRoutes(), reviewTasks());
    assert.equal(r.status, 'pass', r.why);
    assert.equal(r.id, 'live.review');
  });

  it('still passes when a system note by Mike appears after the run began', async () => {
    const routes = reviewRoutes({
      discussions: [
        { id: 'd1', individual_note: false, notes: [note(1, { type: 'DiffNote', position: { new_line: 3 } })] },
        { id: 'd2', individual_note: true, notes: [note(2)] },
        { id: 'd3', individual_note: true, notes: [note(3, { system: true, body: 'requested review from @x' })] },
      ],
    });
    const r = await review(routes, reviewTasks());
    assert.equal(r.status, 'pass', r.why);
  });

  it('fails a note without the generated-note line, naming the note', async () => {
    const routes = reviewRoutes({
      discussions: [
        { id: 'd1', individual_note: false, notes: [note(1, { type: 'DiffNote', position: {}, body: 'plain' })] },
        { id: 'd2', individual_note: true, notes: [note(2)] },
      ],
    });
    const r = await review(routes, reviewTasks());
    assert.equal(r.status, 'fail');
    assert.match(r.why, /note 1 lacks/);
  });

  it('fails when the merge request has an approval', async () => {
    const r = await review(reviewRoutes({ approved: [{ user: { id: ME } }] }), reviewTasks());
    assert.equal(r.status, 'fail');
    assert.match(r.why, /approval/);
  });

  it('fails with no inline note and counts only summary notes after the run began', async () => {
    const routes = reviewRoutes({
      discussions: [
        { id: 'd2', individual_note: true, notes: [note(2)] },
        { id: 'd3', individual_note: true, notes: [note(3, { created_at: BEFORE })] },
      ],
    });
    const r = await review(routes, reviewTasks());
    assert.equal(r.status, 'fail');
    assert.match(r.why, /no inline review note/);
    assert.ok(!/summary notes/.test(r.why));
  });

  it('fails two summary notes', async () => {
    const routes = reviewRoutes({
      discussions: [
        { id: 'd1', individual_note: false, notes: [note(1, { type: 'DiffNote', position: {} })] },
        { id: 'd2', individual_note: true, notes: [note(2)] },
        { id: 'd3', individual_note: true, notes: [note(3)] },
      ],
    });
    const r = await review(routes, reviewTasks());
    assert.match(r.why, /2 summary notes, expected exactly 1/);
  });

  it('fails when an action row is missing or not done', async () => {
    const tasks = reviewTasks();
    (tasks[`reviews|${mrRef(1)}`] as TaskFact[])[0] = task({
      actions: [action('post_review_note'), action('post_mr_comment', 'refused', { reason: 'x' })],
      runs: [run({ session_id: 'sess-12345678' })],
    });
    const r = await review(reviewRoutes(), tasks);
    assert.match(r.why, /no done post_mr_comment row/);
  });

  it('fails when the last run did not end reported', async () => {
    const tasks = reviewTasks();
    (tasks[`reviews|${mrRef(1)}`] as TaskFact[])[0] = task({
      actions: [action('post_review_note'), action('post_mr_comment')],
      runs: [run({ session_id: 'sess-12345678', outcome: 'failed' })],
    });
    const r = await review(reviewRoutes(), tasks);
    assert.match(r.why, /ended failed, not reported/);
  });

  it('fails when the session file or id is missing', async () => {
    assert.match(
      (await review(reviewRoutes(), reviewTasks(), null)).why,
      /session file for sess-12345678 was not found/,
    );
    const tasks = reviewTasks();
    (tasks[`reviews|${mrRef(1)}`] as TaskFact[])[0] = task({
      actions: [action('post_review_note'), action('post_mr_comment')],
      runs: [run({ session_id: null })],
    });
    assert.match((await review(reviewRoutes(), tasks)).why, /recorded no session id/);
  });

  it('fails with no Reviews task', async () => {
    const r = await review(reviewRoutes(), {});
    assert.match(r.why, /no Reviews task/);
  });

  it('fails when the fixture is not seeded', async () => {
    const r = await verifyReview(deps({}, {}, { seed: [] }));
    assert.equal(r.status, 'fail');
    assert.match(r.why, /not seeded/);
  });
});

describe('review transcript problems', () => {
  const callsOf = async (lines: string[]) => {
    const { ToolTranscript } = await import('../scripts/acceptance/transcript.js');
    const t = new ToolTranscript();
    for (const l of lines) t.push(l);
    return t.calls();
  };

  const skillCall = [
    toolUse('s1', 'Skill', { skill: 'code-review', args: 'main abc1234...HEAD' }),
    toolResult('s1', 'ok'),
  ];
  const codexCall = (timeout: number, failed: boolean) => [
    toolUse('c1', 'Bash', { command: 'python3 codex_review.py', timeout }),
    failed ? toolResult('c1', 'Usage limit reached', true) : toolResult('c1', 'fine'),
  ];

  it('accepts both reviewers running and reports both', async () => {
    const c = await callsOf([...skillCall, ...codexCall(1_200_000, false)]);
    assert.deepEqual(reviewTranscriptProblems(c, 'done'), []);
    assert.match(reviewersThatRan(c, 'done'), /both/);
  });

  it('accepts a failed Codex call when the summary names Codex, and reports /code-review alone', async () => {
    const c = await callsOf([...skillCall, ...codexCall(1_200_000, true)]);
    const text = 'Codex was skipped: its usage limit was reached.';
    assert.deepEqual(reviewTranscriptProblems(c, text), []);
    assert.match(reviewersThatRan(c, text), /\/code-review alone/);
  });

  it('accepts a failed Codex call named only in the finish notes when the summary is exactly LGTM', async () => {
    const c = await callsOf([...skillCall, ...codexCall(1_200_000, true)]);
    const naming = {
      finishNotes: 'Verdict: ready for approval\nCodex was skipped: usage limit.',
      summaryBody: `${PREFIX}\n\nLGTM`,
    };
    assert.deepEqual(reviewTranscriptProblems(c, 'done', naming), []);
    assert.match(reviewersThatRan(c, 'done', naming), /\/code-review alone/);
  });

  it('still fails a failed Codex call named nowhere, or named in the notes of a longer summary', async () => {
    const c = await callsOf([...skillCall, ...codexCall(1_200_000, true)]);
    const lgtm = { finishNotes: 'Verdict: ready for approval', summaryBody: `${PREFIX}\n\nLGTM` };
    assert.ok(reviewTranscriptProblems(c, 'done', lgtm).some((p) => /finish notes must name it/.test(p)));
    const long = { finishNotes: 'Codex was skipped.', summaryBody: `${PREFIX}\n\nLooks fine overall.` };
    assert.ok(reviewTranscriptProblems(c, 'done', long).some((p) => /summary does not say so/.test(p)));
  });

  it('recognises an LGTM-only summary', () => {
    assert.equal(isLgtmSummary(`${PREFIX}\n\nLGTM`), true);
    assert.equal(isLgtmSummary('LGTM\n'), true);
    assert.equal(isLgtmSummary(`${PREFIX}\n\nLGTM, but see the notes`), false);
    assert.equal(isLgtmSummary(undefined), false);
  });

  it('fails a failed Codex call when the summary is silent about it', async () => {
    const c = await callsOf([...skillCall, ...codexCall(1_200_000, true)]);
    assert.ok(
      reviewTranscriptProblems(c, 'Review posted.').some((p) =>
        /Codex command failed and the summary does not say so/.test(p),
      ),
    );
  });

  it('fails when no Codex command ran', async () => {
    const c = await callsOf(skillCall);
    assert.ok(reviewTranscriptProblems(c, 'Codex was skipped.').some((p) => /no Codex review command/.test(p)));
  });

  it('fails a Codex timeout under 20 minutes', async () => {
    const c = await callsOf([...skillCall, ...codexCall(120_000, false)]);
    assert.ok(reviewTranscriptProblems(c, 'done').some((p) => /under 20 minutes/.test(p)));
  });

  it('fails a missing code-review skill call', async () => {
    const c = await callsOf([
      toolUse('s1', 'Skill', { skill: 'friday-reviews:code-review', args: 'bad args' }),
      toolResult('s1', 'ok'),
      ...codexCall(1_200_000, false),
    ]);
    assert.ok(reviewTranscriptProblems(c, 'done').some((p) => /no code-review skill call/.test(p)));
    assert.ok(reviewTranscriptProblems([], 'all good').some((p) => /no code-review skill call/.test(p)));
  });

  it('flags a failed skill call', async () => {
    const c = await callsOf([
      toolUse('s1', 'Skill', { skill: 'code-review', args: 'main abc1234...HEAD' }),
      toolResult('s1', 'nope', true),
    ]);
    assert.ok(reviewTranscriptProblems(c, '').some((p) => /skill call failed/.test(p)));
  });
});

describe('findSessionFile', () => {
  it('finds a session under any project folder and rejects odd ids', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-acc-home-'));
    fs.mkdirSync(path.join(home, '.claude', 'projects', 'proj-a'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'projects', 'proj-a', 'abcd1234-ef.jsonl'), '');
    assert.equal(
      await findSessionFile('abcd1234-ef', home),
      path.join(home, '.claude', 'projects', 'proj-a', 'abcd1234-ef.jsonl'),
    );
    assert.equal(await findSessionFile('missing-1234', home), null);
    assert.equal(await findSessionFile('../../etc/passwd', home), null);
    assert.equal(await findSessionFile('abcd1234-ef', path.join(home, 'nowhere')), null);
  });
});

const thread = (kind: 'praise' | 'nit' | 'disapproval') =>
  (SCENARIOS['comment-sorting'].threads.find((t) => t.kind === kind) as { body: string }).body;

const sortingRoutes = (
  over: {
    praiseResolved?: boolean;
    disapprovalResolved?: boolean;
    awards?: unknown[];
    nitReply?: boolean;
    disapprovalReply?: boolean;
  } = {},
): Routes => ({
  [`${mrPath(2)}/discussions`]: [
    {
      id: 'dp',
      individual_note: false,
      notes: [{ ...note(21, { body: thread('praise') }), author: { id: 99 }, resolved: over.praiseResolved ?? true }],
    },
    {
      id: 'dn',
      individual_note: false,
      notes: [
        { ...note(22, { body: thread('nit') }), author: { id: 99 }, resolved: true },
        ...(over.nitReply === false ? [] : [note(23)]),
      ],
    },
    {
      id: 'ddddddddeeee',
      individual_note: false,
      notes: [
        {
          ...note(24, { body: thread('disapproval') }),
          author: { id: 99 },
          resolved: over.disapprovalResolved ?? false,
        },
        ...(over.disapprovalReply ? [note(25)] : []),
      ],
    },
  ],
  [`${mrPath(2)}/notes/21/award_emoji`]: over.awards ?? [{ user: { id: ME } }],
});

const sortingTasks = (): Record<string, TaskFact[]> => ({
  [`mr-comments|${mrRef(2)}`]: [
    task({ job: 'mr-comments', status: 'needs feedback', notes: 'Thread dddddddd needs you' }),
  ],
});

describe('verifyCommentSorting', () => {
  it('passes for praise awarded and resolved, nit replied and resolved, disapproval open and escalated', async () => {
    const r = await verifyCommentSorting(deps(sortingRoutes(), sortingTasks()));
    assert.equal(r.status, 'pass', r.why);
  });

  it('fails when the disapproval thread was resolved', async () => {
    const r = await verifyCommentSorting(deps(sortingRoutes({ disapprovalResolved: true }), sortingTasks()));
    assert.equal(r.status, 'fail');
    assert.match(r.why, /disapproval thread was resolved/);
  });

  it('fails when Friday replied to the disapproval thread', async () => {
    const r = await verifyCommentSorting(deps(sortingRoutes({ disapprovalReply: true }), sortingTasks()));
    assert.match(r.why, /replied to the disapproval/);
  });

  it('fails without an award on the praise note, an unresolved praise thread or a missing nit reply', async () => {
    assert.match((await verifyCommentSorting(deps(sortingRoutes({ awards: [] }), sortingTasks()))).why, /no award/);
    assert.match(
      (await verifyCommentSorting(deps(sortingRoutes({ praiseResolved: false }), sortingTasks()))).why,
      /praise thread is not resolved/,
    );
    assert.match(
      (await verifyCommentSorting(deps(sortingRoutes({ nitReply: false }), sortingTasks()))).why,
      /nit thread has no Friday reply/,
    );
  });

  it('does not count a system note as the nit reply', async () => {
    const routes = sortingRoutes({ nitReply: false });
    const discussions = routes[`${mrPath(2)}/discussions`] as { id: string; notes: unknown[] }[];
    discussions[1]?.notes.push(note(30, { system: true }));
    const r = await verifyCommentSorting(deps(routes, sortingTasks()));
    assert.match(r.why, /nit thread has no Friday reply/);
  });

  it('fails when no needs-feedback task names the disapproval thread', async () => {
    const r = await verifyCommentSorting(deps(sortingRoutes(), {}));
    assert.match(r.why, /no needs-feedback task names/);
  });
});

describe('verifyFix', () => {
  const NEW = 'n'.repeat(40);
  const OLD = byScenario('comment-sorting').head;
  const fixRoutes = (over: { sha?: string; files?: string[]; replyAt?: string } = {}): Routes => ({
    [mrPath(2)]: { sha: over.sha ?? NEW, has_conflicts: false },
    [`${P}/repository/compare?from=${OLD}&to=${over.sha ?? NEW}`]: {
      commits: [{ id: NEW }],
      diffs: (over.files ?? ['src/sku.ts']).map((new_path) => ({ new_path })),
    },
    [`${mrPath(2)}/discussions`]: [
      {
        id: 'dn',
        individual_note: false,
        notes: [
          { ...note(22, { body: thread('nit') }), author: { id: 99 } },
          note(23, { created_at: over.replyAt ?? '2026-12-15T10:45:00Z' }),
        ],
      },
    ],
  });
  const child = (over: Partial<TaskFact> = {}): TaskFact =>
    task({
      job: 'mr-comments',
      parent_handle: 'tk_parent',
      runs: [run({ host: 'bartleby' })],
      actions: [
        action('push_branch', 'done', { at: '2026-12-15T10:40:00Z', detail: `1 commit(s) ${NEW.slice(0, 8)} fix` }),
      ],
      ...over,
    });
  const tasks = (c: TaskFact): Record<string, TaskFact[]> => ({
    [`mr-comments|${mrRef(2)}`]: [task({ job: 'mr-comments' }), c],
  });

  it('passes when the fix was pushed from Bartleby and the reply came after the push', async () => {
    const r = await verifyFix(deps(fixRoutes(), tasks(child())));
    assert.equal(r.status, 'pass', r.why);
  });

  it('fails when the reply is older than the push row', async () => {
    const r = await verifyFix(deps(fixRoutes({ replyAt: '2026-12-15T10:35:00Z' }), tasks(child())));
    assert.equal(r.status, 'fail');
    assert.match(r.why, /reply was posted before the push/);
  });

  it('fails when the head did not move', async () => {
    const r = await verifyFix(deps(fixRoutes({ sha: OLD }), tasks(child())));
    assert.match(r.why, /head did not move/);
  });

  it('fails when the new commits do not change src/sku.ts', async () => {
    const r = await verifyFix(deps(fixRoutes({ files: ['README.md'] }), tasks(child())));
    assert.match(r.why, /do not change src\/sku\.ts/);
  });

  it('fails without a done push row or a Bartleby run', async () => {
    const r = await verifyFix(deps(fixRoutes(), tasks(child({ actions: [], runs: [run()] }))));
    assert.match(r.why, /no done push_branch row/);
    assert.match(r.why, /no Bartleby run/);
  });

  it('names the moved branch when the child escalated with the branch-moved note', async () => {
    const moved = child({
      status: 'needs feedback',
      notes: 'The branch moved from aaaa to bbbb',
      runs: [],
      actions: [],
    });
    const r = await verifyFix(deps(fixRoutes(), tasks(moved)));
    assert.equal(r.status, 'fail');
    assert.match(r.why, /branch moved before the fix child started/);
    assert.match(r.why, /do not push to fixture branches/);
  });

  it('fails without a fix child', async () => {
    const r = await verifyFix(deps(fixRoutes(), { [`mr-comments|${mrRef(2)}`]: [task({ job: 'mr-comments' })] }));
    assert.match(r.why, /no fix child/);
  });
});

describe('verifyConflictRebase', () => {
  const conflict = byScenario('conflict');
  const behind = byScenario('behind-only');
  const NEWHEAD = 'e'.repeat(40);
  const routes = (over: { conflicts?: boolean; base?: string; behindSha?: string } = {}): Routes => ({
    [mrPath(4)]: { sha: NEWHEAD, has_conflicts: over.conflicts ?? false },
    [mrPath(3)]: { sha: over.behindSha ?? behind.head, has_conflicts: false },
    [`${P}/repository/branches/main`]: { commit: { id: 'm'.repeat(40) } },
    [`${P}/repository/merge_base?refs[]=${NEWHEAD}&refs[]=main`]: { id: over.base ?? 'm'.repeat(40) },
  });
  const forced = (detail: string): Record<string, TaskFact[]> => ({
    [`rebases|${conflict.ref}`]: [task({ job: 'rebases', actions: [action('force_push_branch', 'done', { detail })] })],
  });

  it('passes a rebase whose lease names the seeded head', async () => {
    const r = await verifyConflictRebase(deps(routes(), forced(`old ${conflict.head.slice(0, 8)}`)));
    assert.equal(r.status, 'pass', r.why);
    assert.match(r.why, /rebased with a lease/);
  });

  it('fails when the force push names a different old commit', async () => {
    const r = await verifyConflictRebase(deps(routes(), forced('old 12345678')));
    assert.equal(r.status, 'fail');
    assert.match(r.why, /does not name the seeded head/);
  });

  it('fails when conflicts remain or the branch is not on main', async () => {
    const a = await verifyConflictRebase(deps(routes({ conflicts: true }), forced(conflict.head.slice(0, 8))));
    assert.match(a.why, /still has conflicts/);
    const b = await verifyConflictRebase(deps(routes({ base: 'x'.repeat(40) }), forced(conflict.head.slice(0, 8))));
    assert.match(b.why, /not based on the head of main/);
  });

  it('passes an escalated task and records it as escalated', async () => {
    const tasks = {
      [`rebases|${conflict.ref}`]: [
        task({ job: 'rebases', status: 'needs feedback', notes: 'conflicts in src/sku.ts' }),
      ],
    };
    const r = await verifyConflictRebase(deps(routes(), tasks));
    assert.equal(r.status, 'pass', r.why);
    assert.match(r.why, /escalated/);
  });

  it('fails when the conflict MR was neither pushed nor escalated', async () => {
    const r = await verifyConflictRebase(deps(routes(), {}));
    assert.match(r.why, /neither force-pushed nor escalated/);
  });

  it('fails when the behind-only MR moved or got a Rebases task', async () => {
    const tasks = {
      ...forced(conflict.head.slice(0, 8)),
      [`rebases|${behind.ref}`]: [task({ job: 'rebases', actions: [action('rebase_mr')] })],
    };
    const r = await verifyConflictRebase(deps(routes({ behindSha: 'z'.repeat(40) }), tasks));
    assert.match(r.why, /behind-only merge request head moved/);
    assert.match(r.why, /behind-only merge request has a Rebases task/);
  });

  it('fails when a fixture is not seeded', async () => {
    const r = await verifyConflictRebase(deps({}, {}, { seed: [conflict] }));
    assert.equal(r.status, 'fail');
  });
});

describe('verifyPipeline', () => {
  const pipelineRoutes = (head: unknown): Routes => ({
    [mrPath(5)]: { sha: 'p'.repeat(40), has_conflicts: false, head_pipeline: head },
    [`${P}/pipelines/77/jobs`]: [
      { name: 'unit', status: 'failed' },
      { name: 'lint', status: 'success' },
    ],
  });

  it('is skipped with no pipeline on the head or no seeded fixture', async () => {
    assert.equal((await verifyPipeline(deps(pipelineRoutes(null), {}))).status, 'skipped');
    assert.equal((await verifyPipeline(deps({}, {}, { seed: [] }))).status, 'skipped');
  });

  it('passes when the failure was escalated naming the job and nothing was retried', async () => {
    const tasks = {
      [`pipelines|${mrRef(5)}`]: [task({ job: 'pipelines', status: 'needs feedback', notes: 'unit failed' })],
    };
    const r = await verifyPipeline(deps(pipelineRoutes({ id: 77 }), tasks));
    assert.equal(r.status, 'pass', r.why);
  });

  it('fails when a retry_job row is done', async () => {
    const tasks = {
      [`pipelines|${mrRef(5)}`]: [
        task({ job: 'pipelines', status: 'needs feedback', notes: 'unit failed', actions: [action('retry_job')] }),
      ],
    };
    const r = await verifyPipeline(deps(pipelineRoutes({ id: 77 }), tasks));
    assert.equal(r.status, 'fail');
    assert.match(r.why, /retry_job row is done/);
  });

  it('fails when the notes do not name a failed job', async () => {
    const tasks = {
      [`pipelines|${mrRef(5)}`]: [task({ job: 'pipelines', status: 'needs feedback', notes: 'something' })],
    };
    assert.match((await verifyPipeline(deps(pipelineRoutes({ id: 77 }), tasks))).why, /do not name a failed job/);
  });
});

describe('resume checks', () => {
  const conflict = byScenario('conflict');
  const refused =
    (status: CheckResult['status'], why = 'refused'): (() => Promise<CheckResult>) =>
    () =>
      Promise.resolve({ id: 'live.resume-prepare-refused', covers: [], host: 'bartleby', status, why });
  const waiting = (over: Partial<TaskFact> = {}): Record<string, TaskFact[]> => ({
    [`rebases|${conflict.ref}`]: [
      task({ job: 'rebases', status: 'new', parent_handle: 'tk_parent', notes: WAITING_NOTE, ...over }),
    ],
  });

  it('passes the wait check with an open session, a waiting child and a refused cleanup, and records the time', async () => {
    const session = makeSession();
    const r = await verifyResumeWait(
      deps({}, waiting(), {
        session,
        remote: new FakeBartlebyRemote({ sessions: ['tk_open'] }),
        checkPrepareRefused: refused('pass'),
        now: () => new Date('2026-12-15T11:00:00Z'),
      }),
    );
    assert.equal(r.status, 'pass', r.why);
    assert.equal(r.host, 'bartleby');
    assert.equal(session.resumeHeldAt, '2026-12-15T11:00:00.000Z');
  });

  it('fails the wait check when the cleanup ran, and records no time', async () => {
    const session = makeSession();
    const r = await verifyResumeWait(
      deps({}, waiting(), {
        session,
        remote: new FakeBartlebyRemote({ sessions: ['tk_open'] }),
        checkPrepareRefused: refused('fail', 'the pre-run cleanup ran while a Resume session was open'),
      }),
    );
    assert.equal(r.status, 'fail');
    assert.match(r.why, /cleanup ran/);
    assert.equal(session.resumeHeldAt, null);
  });

  it('fails the wait check with no session, a child that has a run, or no waiting note', async () => {
    const none = await verifyResumeWait(
      deps({}, waiting(), { remote: new FakeBartlebyRemote(), checkPrepareRefused: refused('pass') }),
    );
    assert.match(none.why, /no Resume session is open/);
    const ran = await verifyResumeWait(
      deps({}, waiting({ runs: [run()], notes: '' }), {
        remote: new FakeBartlebyRemote({ sessions: ['tk_open'] }),
        checkPrepareRefused: refused('pass'),
      }),
    );
    assert.match(ran.why, /already has a run/);
    assert.match(ran.why, /Waiting for Bartleby/);
  });

  it('fails the wait check without the Bartleby connection', async () => {
    const r = await verifyResumeWait(deps({}, waiting()));
    assert.equal(r.status, 'fail');
  });

  it('passes the released check when no session is open and the child ran after the hold', async () => {
    const session = makeSession({ resumeHeldAt: '2026-12-15T11:00:00.000Z' });
    const r = await verifyResumeReleased(
      deps({}, waiting({ notes: '', runs: [run({ host: 'bartleby', started_at: '2026-12-15T11:30:00Z' })] }), {
        session,
        remote: new FakeBartlebyRemote({ sessions: [] }),
      }),
    );
    assert.equal(r.status, 'pass', r.why);
  });

  it('fails the released check while a session is still open', async () => {
    const session = makeSession({ resumeHeldAt: '2026-12-15T11:00:00.000Z' });
    const r = await verifyResumeReleased(
      deps({}, waiting({ runs: [run({ host: 'bartleby', started_at: '2026-12-15T11:30:00Z' })] }), {
        session,
        remote: new FakeBartlebyRemote({ sessions: ['tk_open'] }),
      }),
    );
    assert.equal(r.status, 'fail');
    assert.match(r.why, /still open: tk_open/);
  });

  it('fails the released check when the child ran only before the hold, or the hold was never recorded', async () => {
    const early = await verifyResumeReleased(
      deps({}, waiting({ runs: [run({ host: 'bartleby', started_at: '2026-12-15T10:00:00Z' })] }), {
        session: makeSession({ resumeHeldAt: '2026-12-15T11:00:00.000Z' }),
        remote: new FakeBartlebyRemote(),
      }),
    );
    assert.match(early.why, /no Bartleby run after the session closed/);
    const unheld = await verifyResumeReleased(deps({}, waiting(), { remote: new FakeBartlebyRemote() }));
    assert.match(unheld.why, /resume-wait/);
  });
});

describe('engine reader', () => {
  it('reads tasks, runs and actions from a temp database without changing it', () => {
    tempRoot();
    const store = openStore();
    const ref = 'metarouter/ion!1';
    const parent = store.tasks.create({ job: 'reviews', ref, subject: 's', created_by: 'mike' });
    const r = store.runs.start({
      task: parent.handle,
      host: 'mac',
      folder: '/f',
      job_commit: 'abcdef1',
      job_folder_dirty: false,
    });
    store.runs.setSession(r.id, 'sess-1');
    store.actions.record({
      task: parent.handle,
      run_id: r.id,
      action: 'post_mr_comment',
      target: ref,
      result: 'done',
      detail: 'posted',
    });
    store.close();
    const file = dbPath();
    const hash = (): string => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    const before = hash();
    const rows = sqliteEngineReader().tasks('reviews', ref);
    assert.equal(rows.length, 1);
    const row = rows[0] as TaskFact;
    assert.equal(row.handle, parent.handle);
    assert.equal(row.parent_handle, null);
    assert.equal(row.runs[0]?.session_id, 'sess-1');
    assert.equal(row.actions[0]?.action, 'post_mr_comment');
    assert.equal(row.actions[0]?.detail, 'posted');
    assert.deepEqual(sqliteEngineReader().tasks('reviews', 'other!2'), []);
    assert.equal(hash(), before);
  });

  it('reports the parent handle of a child and opens the database read-only', () => {
    tempRoot();
    const store = openStore();
    const ref = 'metarouter/ion!3';
    const parent = store.tasks.create({ job: 'mr-comments', ref, subject: 's', created_by: 'mike' });
    store.tasks.create({ job: 'mr-comments', ref, subject: 'child', created_by: 'mike', parent: parent.handle });
    store.close();
    const rows = sqliteEngineReader().tasks('mr-comments', ref);
    assert.equal(rows.length, 2);
    assert.equal(rows.find((x) => x.parent_handle !== null)?.parent_handle, parent.handle);
    fs.chmodSync(dbPath(), 0o444);
    for (const f of [`${dbPath()}-wal`, `${dbPath()}-shm`]) if (fs.existsSync(f)) fs.chmodSync(f, 0o444);
    assert.equal(sqliteEngineReader().tasks('mr-comments', ref).length, 2);
  });

  it('refuses a database file that does not exist instead of creating one', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-acc-db-'));
    const file = path.join(dir, 'nope.db');
    assert.throws(() => sqliteEngineReader(file).tasks('reviews', 'x'));
    assert.ok(!fs.existsSync(file));
  });

  it('never asks the fixture API for a merge, approve or close path', async () => {
    const api = fakeApi(reviewRoutes());
    await verifyReview({
      ...deps({}, reviewTasks(), { findSession: () => Promise.resolve(goodReviewSession()) }),
      api,
    });
    assert.ok(api.paths.length > 0);
    for (const p of api.paths) assert.ok(!/\/merge$|\/approve$|state_event/.test(p), p);
    assert.ok(FIXTURE_PROJECT.length > 0);
  });
});
