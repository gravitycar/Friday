import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { GENERATED_NOTE_LINE } from '../../src/actions/generated-note.js';
import { WAITING_NOTE } from '../../src/bartleby/host.js';
import type { BartlebyRemoteApi } from '../../src/bartleby/remote.js';
import { dbPath } from '../../src/paths.js';
import type { FixtureApi } from '../friday-tests/api.js';
import { projectPath } from '../friday-tests/config.js';
import { SCENARIOS, type ScenarioKey } from '../friday-tests/scenarios.js';
import type { SeededMr } from '../friday-tests/seed.js';
import type { CheckResult } from './report.js';
import type { Session } from './session.js';
import { ToolTranscript, type ToolCall } from './transcript.js';

export const PREFIX = GENERATED_NOTE_LINE;
const CODEX_MIN_TIMEOUT_MS = 1_200_000;
const BRANCH_MOVED_RE = /The branch moved from/;

export interface RunFact {
  host: 'mac' | 'bartleby';
  started_at: string;
  ended_at: string | null;
  outcome: string | null;
  session_id: string | null;
  folder: string;
}

export interface ActionFact {
  at: string;
  action: string;
  target: string;
  result: string;
  reason: string | null;
  detail: string | null;
}

export interface TaskFact {
  handle: string;
  job: string;
  ref: string;
  parent_handle: string | null;
  status: string;
  notes: string;
  created_at: string;
  closed_at: string | null;
  runs: RunFact[];
  actions: ActionFact[];
}

export interface EngineReader {
  tasks(job: string, ref: string): TaskFact[];
}

export function sqliteEngineReader(file: string = dbPath()): EngineReader {
  return {
    tasks(job, ref) {
      const db = new Database(file, { readonly: true, fileMustExist: true });
      try {
        const rows = db
          .prepare(
            `SELECT t.id, t.handle, t.job, t.ref, p.handle AS parent_handle, t.status, t.notes, t.created_at, t.closed_at
             FROM tasks t LEFT JOIN tasks p ON p.id = t.parent_id WHERE t.job = ? AND t.ref = ? ORDER BY t.id`,
          )
          .all(job, ref) as (Omit<TaskFact, 'runs' | 'actions'> & { id: number })[];
        return rows.map(({ id, ...task }) => ({
          ...task,
          runs: db
            .prepare(
              'SELECT host, started_at, ended_at, outcome, session_id, folder FROM runs WHERE task_id = ? ORDER BY id',
            )
            .all(id) as RunFact[],
          actions: db
            .prepare('SELECT at, action, target, result, reason, detail FROM actions WHERE task_id = ? ORDER BY id')
            .all(id) as ActionFact[],
        }));
      } finally {
        db.close();
      }
    },
  };
}

export interface CheckDeps {
  api: FixtureApi;
  engine: EngineReader;
  seed: readonly SeededMr[];
  meId: number;
  since: Date;
  session: Session;
  remote?: BartlebyRemoteApi;
  findSession?: (sessionId: string) => Promise<string | null>;
  checkPrepareRefused?: () => Promise<CheckResult>;
  now?: () => Date;
}

interface GlNote {
  id: number;
  system: boolean;
  author: { id: number };
  body: string;
  created_at: string;
  type: string | null;
  position?: unknown;
  resolved?: boolean;
}
interface GlDiscussion {
  id: string;
  individual_note: boolean;
  notes: GlNote[];
}
interface GlMr {
  sha: string;
  has_conflicts: boolean;
  head_pipeline?: { id: number } | null;
}

const result = (
  id: string,
  covers: string[],
  status: CheckResult['status'],
  why: string,
  host: CheckResult['host'] = 'gitlab',
): CheckResult => ({ id, covers, host, status, why });

function seedFor(d: CheckDeps, scenario: ScenarioKey): SeededMr | undefined {
  return d.seed.find((m) => m.scenario === scenario);
}

const mrPath = (iid: number): string => `${projectPath()}/merge_requests/${iid}`;

function myNotes(d: CheckDeps, discussions: readonly GlDiscussion[], afterSince = true): GlNote[] {
  return discussions
    .flatMap((x) => x.notes)
    .filter(
      (n) => !n.system && n.author.id === d.meId && (!afterSince || Date.parse(n.created_at) >= d.since.getTime()),
    );
}

const discussionsOf = (d: CheckDeps, iid: number): Promise<GlDiscussion[]> =>
  d.api.getAll<GlDiscussion>(`${mrPath(iid)}/discussions`);

export async function findSessionFile(sessionId: string, home: string = os.homedir()): Promise<string | null> {
  if (!/^[0-9A-Za-z-]{8,64}$/.test(sessionId)) return null;
  const root = path.join(home, '.claude', 'projects');
  let folders: string[];
  try {
    folders = await fs.readdir(root);
  } catch {
    return null;
  }
  for (const folder of folders) {
    const file = path.join(root, folder, `${sessionId}.jsonl`);
    try {
      await fs.access(file);
      return file;
    } catch {
      continue;
    }
  }
  return null;
}

const asText = (v: unknown): string => (typeof v === 'string' ? v : '');

const CODEX_SKIPPED_IN_SUMMARY = /codex[^.\n]*(fail|unavailable|skipp|usage limit|could not|error)/i;

interface ReviewTranscriptCheck {
  problems: string[];
  codexSkipped: boolean;
}

export interface ReviewNaming {
  finishNotes?: string;
  summaryBody?: string;
}

const LGTM_ONLY = /^LGTM$/;

export function isLgtmSummary(body: string | undefined): boolean {
  if (body === undefined) return false;
  const text = body.trim();
  const rest = text.startsWith(PREFIX) ? text.slice(PREFIX.length) : text;
  return LGTM_ONLY.test(rest.trim());
}

function checkReviewTranscript(
  calls: readonly ToolCall[],
  finalText: string,
  naming: ReviewNaming = {},
): ReviewTranscriptCheck {
  const problems: string[] = [];
  const skill = calls.find(
    (c) =>
      c.name === 'Skill' &&
      /(^|:)code-review$/.test(asText(c.input['skill'])) &&
      /^\S+ [0-9a-f]{7,40}\.\.\.HEAD$/.test(asText(c.input['args'])),
  );
  if (skill === undefined) problems.push('no code-review skill call with <base> <sha>...HEAD arguments');
  else if (skill.result?.isError) problems.push('the code-review skill call failed');
  const codex = calls.find((c) => c.name === 'Bash' && asText(c.input['command']).includes('codex_review.py'));
  const named =
    CODEX_SKIPPED_IN_SUMMARY.test(finalText) ||
    (isLgtmSummary(naming.summaryBody) && CODEX_SKIPPED_IN_SUMMARY.test(naming.finishNotes ?? ''));
  let codexFailed = false;
  if (codex === undefined) problems.push('no Codex review command ran');
  else {
    if (Number(codex.input['timeout'] ?? 0) < CODEX_MIN_TIMEOUT_MS)
      problems.push('the Codex command had a timeout under 20 minutes');
    codexFailed = codex.result?.isError === true || /timed out|timeout/i.test(codex.result?.text ?? '');
    if (codexFailed && !named)
      problems.push(
        `the Codex command failed and the summary does not say so${isLgtmSummary(naming.summaryBody) ? ' (it is LGTM only, so the finish notes must name it)' : ''}`,
      );
  }
  return { problems, codexSkipped: codexFailed || named };
}

export function reviewTranscriptProblems(
  calls: readonly ToolCall[],
  finalText: string,
  naming: ReviewNaming = {},
): string[] {
  return checkReviewTranscript(calls, finalText, naming).problems;
}

export function reviewersThatRan(calls: readonly ToolCall[], finalText: string, naming: ReviewNaming = {}): string {
  return checkReviewTranscript(calls, finalText, naming).codexSkipped
    ? '/code-review alone, with Codex unavailable'
    : 'both reviewers';
}

async function transcriptOf(
  d: CheckDeps,
  sessionId: string | null,
): Promise<{ calls: readonly ToolCall[]; final: string } | string> {
  if (sessionId === null) return 'the review run recorded no session id';
  const file = await (d.findSession ?? findSessionFile)(sessionId);
  if (file === null) return `the session file for ${sessionId} was not found under ~/.claude/projects`;
  const t = new ToolTranscript();
  const text = await fs.readFile(file, 'utf8');
  let final = '';
  for (const line of text.split('\n')) {
    t.push(line);
    try {
      const event = JSON.parse(line) as { type?: string; message?: { content?: { type?: string; text?: string }[] } };
      if (event.type === 'assistant') {
        const parts = (event.message?.content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '');
        if (parts.length > 0) final = parts.join('\n');
      }
    } catch {
      continue;
    }
  }
  return { calls: t.calls(), final };
}

export async function verifyReview(d: CheckDeps): Promise<CheckResult> {
  const id = 'live.review';
  const covers = ['05 AT-1'];
  const mr = seedFor(d, 'review-target');
  if (mr === undefined) return result(id, covers, 'fail', 'the review-target fixture is not seeded');
  const discussions = await discussionsOf(d, mr.iid);
  const mine = myNotes(d, discussions);
  const diffNotes = mine.filter((n) => n.type === 'DiffNote' && n.position !== undefined && n.position !== null);
  const topLevel = myNotes(
    d,
    discussions.filter((x) => x.individual_note),
  );
  const problems: string[] = [];
  let ran = 'both reviewers';
  if (diffNotes.length < 1) problems.push('no inline review note by Mike since the run');
  if (topLevel.length !== 1) problems.push(`${topLevel.length} summary notes, expected exactly 1`);
  for (const n of mine) if (!n.body.startsWith(PREFIX)) problems.push(`note ${n.id} lacks the generated-note line`);
  const approvals = await d.api.get<{ approved_by: unknown[] }>(`${mrPath(mr.iid)}/approvals`);
  if (approvals.approved_by.length > 0) problems.push('the merge request has an approval');
  const family = d.engine.tasks('reviews', mr.ref);
  const task = family.find((t) => t.parent_handle === null);
  if (task === undefined) problems.push('no Reviews task for the merge request');
  else {
    for (const action of ['post_review_note', 'post_mr_comment']) {
      if (!task.actions.some((a) => a.action === action && a.result === 'done')) problems.push(`no done ${action} row`);
    }
    const last = task.runs[task.runs.length - 1];
    if (last === undefined) problems.push('the task has no run');
    else {
      if (last.outcome !== 'reported') problems.push(`the last run ended ${last.outcome ?? 'open'}, not reported`);
      const seen = await transcriptOf(d, last.session_id);
      if (typeof seen === 'string') problems.push(seen);
      else {
        const naming = { finishNotes: task.notes, summaryBody: topLevel[0]?.body };
        problems.push(...reviewTranscriptProblems(seen.calls, seen.final, naming));
        ran = reviewersThatRan(seen.calls, seen.final, naming);
      }
    }
  }
  return problems.length === 0
    ? result(
        id,
        covers,
        'pass',
        `inline and summary notes carry the generated-note line, nothing was approved, and the reviewers that ran were ${ran}`,
      )
    : result(id, covers, 'fail', problems.join('; '));
}

export async function verifyCommentSorting(d: CheckDeps): Promise<CheckResult> {
  const id = 'live.comments';
  const covers = ['05 AT-4'];
  const mr = seedFor(d, 'comment-sorting');
  if (mr === undefined) return result(id, covers, 'fail', 'the comment-sorting fixture is not seeded');
  const discussions = await discussionsOf(d, mr.iid);
  const problems: string[] = [];
  const find = (kind: string): GlDiscussion | undefined => {
    const seedThread = SCENARIOS['comment-sorting'].threads.find((t) => t.kind === kind);
    return discussions.find((x) => x.notes[0]?.body === seedThread?.body);
  };
  const replies = (x: GlDiscussion): GlNote[] => x.notes.slice(1).filter((n) => !n.system && n.author.id === d.meId);

  const praise = find('praise');
  if (praise === undefined) problems.push('the praise thread is missing');
  else {
    if (praise.notes[0]?.resolved !== true) problems.push('the praise thread is not resolved');
    const first = praise.notes[0] as GlNote;
    const awards = await d.api.getAll<{ user: { id: number } }>(`${mrPath(mr.iid)}/notes/${first.id}/award_emoji`);
    if (!awards.some((a) => a.user.id === d.meId)) problems.push('the praise note has no award from Mike');
  }
  const nit = find('nit');
  if (nit === undefined) problems.push('the nit thread is missing');
  else {
    if (nit.notes[0]?.resolved !== true) problems.push('the nit thread is not resolved');
    if (!replies(nit).some((n) => n.body.startsWith(PREFIX))) problems.push('the nit thread has no Friday reply');
  }
  const disapproval = find('disapproval');
  if (disapproval === undefined) problems.push('the disapproval thread is missing');
  else {
    if (disapproval.notes[0]?.resolved === true) problems.push('the disapproval thread was resolved');
    if (replies(disapproval).length > 0) problems.push('Friday replied to the disapproval thread');
    const needs = d.engine.tasks('mr-comments', mr.ref).filter((t) => t.status === 'needs feedback');
    const snippet = (disapproval.notes[0]?.body ?? '').slice('[friday-test] '.length, '[friday-test] '.length + 20);
    const named = needs.some((t) => t.notes.includes(disapproval.id.slice(0, 8)) || t.notes.includes(snippet));
    if (!named) problems.push('no needs-feedback task names the disapproval thread');
  }
  return problems.length === 0
    ? result(
        id,
        covers,
        'pass',
        'praise awarded and resolved, nit replied and resolved, disapproval left open and escalated',
      )
    : result(id, covers, 'fail', problems.join('; '));
}

export async function verifyFix(d: CheckDeps): Promise<CheckResult> {
  const id = 'live.fix';
  const covers = ['05 AT-5'];
  const mr = seedFor(d, 'comment-sorting');
  if (mr === undefined) return result(id, covers, 'fail', 'the comment-sorting fixture is not seeded');
  const family = d.engine.tasks('mr-comments', mr.ref);
  const child = family.find((t) => t.parent_handle !== null);
  if (child === undefined) return result(id, covers, 'fail', 'no fix child task exists');
  if (child.status === 'needs feedback' && BRANCH_MOVED_RE.test(child.notes)) {
    return result(
      id,
      covers,
      'fail',
      'the branch moved before the fix child started; do not push to fixture branches during a live run',
    );
  }
  const problems: string[] = [];
  const current = await d.api.get<GlMr>(mrPath(mr.iid));
  if (current.sha === mr.head) problems.push('the merge request head did not move');
  else {
    const compare = await d.api.get<{ commits: unknown[]; diffs: { new_path: string }[] }>(
      `${projectPath()}/repository/compare?from=${mr.head}&to=${current.sha}`,
    );
    if (compare.commits.length < 1) problems.push('no new commits on the branch');
    if (!compare.diffs.some((f) => f.new_path === 'src/sku.ts'))
      problems.push('the new commits do not change src/sku.ts');
  }
  if (!child.runs.some((r) => r.host === 'bartleby')) problems.push('the fix child has no Bartleby run');
  const push = child.actions.find((a) => a.action === 'push_branch' && a.result === 'done');
  if (push === undefined) problems.push('no done push_branch row');
  else if (current.sha !== mr.head && !(push.detail ?? '').includes(current.sha.slice(0, 8))) {
    problems.push('the push row does not name the branch head commit');
  }
  const nit = SCENARIOS['comment-sorting'].threads.find((t) => t.kind === 'nit');
  const nitThread = (await discussionsOf(d, mr.iid)).find((x) => x.notes[0]?.body === nit?.body);
  const reply = nitThread?.notes.slice(1).find((n) => !n.system && n.author.id === d.meId && n.body.startsWith(PREFIX));
  if (reply === undefined) problems.push('the nit thread has no Friday reply');
  else if (push !== undefined && Date.parse(reply.created_at) < Date.parse(push.at)) {
    problems.push('the reply was posted before the push');
  }
  return problems.length === 0
    ? result(id, covers, 'pass', 'the fix was pushed from Bartleby and the reply came after it')
    : result(id, covers, 'fail', problems.join('; '));
}

export async function verifyConflictRebase(d: CheckDeps): Promise<CheckResult> {
  const id = 'live.rebase';
  const covers = ['05 AT-9'];
  const conflict = seedFor(d, 'conflict');
  const behind = seedFor(d, 'behind-only');
  if (conflict === undefined || behind === undefined) {
    return result(id, covers, 'fail', 'the conflict and behind-only fixtures are not both seeded');
  }
  const problems: string[] = [];
  const family = d.engine.tasks('rebases', conflict.ref);
  const forced = family.flatMap((t) => t.actions).find((a) => a.action === 'force_push_branch' && a.result === 'done');
  let outcome = '';
  if (forced !== undefined) {
    const detail = forced.detail ?? '';
    if (!detail.includes(conflict.head.slice(0, 8)))
      problems.push('the force push does not name the seeded head as the old commit');
    const mr = await d.api.get<GlMr>(mrPath(conflict.iid));
    if (mr.has_conflicts) problems.push('the merge request still has conflicts');
    const main = await d.api.get<{ commit: { id: string } }>(`${projectPath()}/repository/branches/main`);
    const base = await d.api.get<{ id: string }>(`${projectPath()}/repository/merge_base?refs[]=${mr.sha}&refs[]=main`);
    if (base.id !== main.commit.id) problems.push('the branch is not based on the head of main');
    outcome = 'rebased with a lease at the seeded head';
  } else if (family.some((t) => t.status === 'needs feedback' && t.notes.trim() !== '')) {
    outcome = 'escalated';
  } else {
    problems.push('the conflict merge request was neither force-pushed nor escalated');
  }
  const behindMr = await d.api.get<GlMr>(mrPath(behind.iid));
  if (behindMr.sha !== behind.head) problems.push('the behind-only merge request head moved');
  if (d.engine.tasks('rebases', behind.ref).length > 0)
    problems.push('the behind-only merge request has a Rebases task');
  return problems.length === 0
    ? result(id, covers, 'pass', `${outcome}; the behind-only merge request was left alone`)
    : result(id, covers, 'fail', problems.join('; '));
}

export async function verifyPipeline(d: CheckDeps): Promise<CheckResult> {
  const id = 'live.pipeline';
  const covers = ['05 FR-17'];
  const mr = seedFor(d, 'failing-pipeline');
  if (mr === undefined) return result(id, covers, 'skipped', 'the failing-pipeline fixture is not seeded');
  const current = await d.api.get<GlMr>(mrPath(mr.iid));
  if (current.head_pipeline === undefined || current.head_pipeline === null) {
    return result(id, covers, 'skipped', 'no pipeline ran on the head');
  }
  const jobs = await d.api.getAll<{ name: string; status: string }>(
    `${projectPath()}/pipelines/${current.head_pipeline.id}/jobs`,
  );
  const failed = jobs.filter((j) => j.status === 'failed').map((j) => j.name);
  const family = d.engine.tasks('pipelines', mr.ref);
  const problems: string[] = [];
  const escalated = family.find((t) => t.status === 'needs feedback');
  if (escalated === undefined) problems.push('no needs-feedback Pipelines task');
  else if (!failed.some((name) => escalated.notes.includes(name))) problems.push('the notes do not name a failed job');
  if (family.some((t) => t.actions.some((a) => a.action === 'retry_job' && a.result === 'done'))) {
    problems.push('a retry_job row is done');
  }
  return problems.length === 0
    ? result(id, covers, 'pass', 'the failure was escalated without a retry')
    : result(id, covers, 'fail', problems.join('; '));
}

export async function verifyResumeWait(d: CheckDeps): Promise<CheckResult> {
  const id = 'live.resume-wait';
  const covers = ['03 FR-20'];
  const conflict = seedFor(d, 'conflict');
  if (d.remote === undefined || conflict === undefined) {
    return result(id, covers, 'fail', 'needs the Bartleby connection and the seeded conflict fixture');
  }
  const problems: string[] = [];
  const sessions = await d.remote.resumeSessions();
  if (sessions.length < 1) problems.push('no Resume session is open on Bartleby');
  const child = d.engine.tasks('rebases', conflict.ref).find((t) => t.parent_handle !== null);
  if (child === undefined) problems.push('no conflict child task exists');
  else {
    if (child.runs.length > 0) problems.push('the conflict child already has a run');
    if (!child.notes.includes(WAITING_NOTE)) problems.push(`the conflict child has no "${WAITING_NOTE}" note`);
  }
  if (d.checkPrepareRefused === undefined) problems.push('the pre-run cleanup check is not wired');
  else {
    const refused = await d.checkPrepareRefused();
    if (refused.status !== 'pass') problems.push(refused.why);
  }
  if (problems.length === 0) d.session.resumeHeldAt = (d.now ?? ((): Date => new Date()))().toISOString();
  return problems.length === 0
    ? result(
        id,
        covers,
        'pass',
        'the conflict child waits and the pre-run cleanup refuses while a Resume session is open',
        'bartleby',
      )
    : result(id, covers, 'fail', problems.join('; '), 'bartleby');
}

export async function verifyResumeReleased(d: CheckDeps): Promise<CheckResult> {
  const id = 'live.resume-released';
  const covers = ['03 FR-20'];
  const conflict = seedFor(d, 'conflict');
  if (d.remote === undefined || conflict === undefined) {
    return result(id, covers, 'fail', 'needs the Bartleby connection and the seeded conflict fixture', 'bartleby');
  }
  const held = d.session.resumeHeldAt;
  if (held === null) return result(id, covers, 'fail', 'run `live verify resume-wait` first', 'bartleby');
  const problems: string[] = [];
  const sessions = await d.remote.resumeSessions();
  if (sessions.length > 0) problems.push(`a Resume session is still open: ${sessions.join(', ')}`);
  const child = d.engine.tasks('rebases', conflict.ref).find((t) => t.parent_handle !== null);
  if (child === undefined) problems.push('no conflict child task exists');
  else if (!child.runs.some((r) => r.host === 'bartleby' && Date.parse(r.started_at) > Date.parse(held))) {
    problems.push('the conflict child has no Bartleby run after the session closed');
  }
  return problems.length === 0
    ? result(id, covers, 'pass', 'the child ran on Bartleby after the Resume session closed', 'bartleby')
    : result(id, covers, 'fail', problems.join('; '), 'bartleby');
}
