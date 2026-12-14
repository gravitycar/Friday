import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseMrRef } from '../actions/refs.js';
import { jobDefinition, editableFields, JOB_KEYS } from '../jobs/registry.js';
import { jobFolder, jobNextRuns } from '../jobs/job-file.js';
import type { JobLibrary } from '../jobs/library.js';
import { JOB_LABELS } from '../store/index.js';
import type { ActionRow, RunOutcome, RunRecord, Store, TaskRecord } from '../store/index.js';
import type {
  ActionRecord,
  HandledQuery,
  ItemAction,
  JobKey,
  JobView,
  NextRuns,
  RunSummary,
  TaskDetail,
  TaskLink,
  TaskRow,
} from './contract.js';
import { ApiRefusal } from './errors.js';

export interface ViewDeps {
  store: Store;
  jobs: JobLibrary;
  checkout: () => string | null;
}

export const HANDLED_DEFAULT_DAYS = 7;
export const TRIM_MARKER = '[Earlier notes trimmed.]';
const NOTES_LINE_LIMIT = 200;
const DAY_MS = 24 * 60 * 60 * 1000;

export const RUN_OUTCOME_TEXT: Record<RunOutcome, string> = {
  reported: 'Reported',
  no_report: 'Ended without a report',
  budget_cap: 'Hit the budget cap',
  usage_limit: 'Stopped by a usage limit',
  stopped: 'Stopped by Mike',
  interrupted: 'Interrupted by an engine restart',
  failed: 'Failed',
};

export interface ActionFacts {
  awaiting: boolean;
  openChildren: boolean;
  hasSession: boolean;
  refUrl: string | null;
}

export function actionsFor(t: TaskRecord, f: ActionFacts): ItemAction[] {
  const a: ItemAction[] = [];
  if (f.awaiting) a.push('approve', 'dismiss');
  else if (t.status === 'needs feedback') {
    if (!f.openChildren) a.push('done');
    a.push('dismiss');
  }
  if (f.refUrl !== null) a.push('open');
  if (f.hasSession) a.push('resume');
  return a;
}

const SHORTCUT_REF_RE = /^sc-(\d+)$/;
const JOB_FILE_REF_RE = /^jobs\/[a-z0-9._-]+(\/job\.md)?$/;

export function refUrl(ref: string, checkout: string | null): string | null {
  const mr = parseMrRef(ref);
  if (mr !== null) return `https://gitlab.com/${mr.project}/-/merge_requests/${mr.iid}`;
  const story = SHORTCUT_REF_RE.exec(ref);
  if (story !== null) return `https://app.shortcut.com/metarouter/story/${story[1] as string}`;
  if (checkout !== null && JOB_FILE_REF_RE.test(ref) && !ref.split('/').includes('..')) {
    return pathToFileURL(path.join(checkout, ref)).href;
  }
  return null;
}

export function notesFirstLine(notes: string): string {
  const line = notes
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l !== '' && l !== TRIM_MARKER);
  if (line === undefined) return '';
  const chars = [...line];
  return chars.length <= NOTES_LINE_LIMIT ? line : `${chars.slice(0, NOTES_LINE_LIMIT - 1).join('')}…`;
}

export function toTaskLink(t: TaskRecord): TaskLink {
  return { handle: t.handle, name: t.name, status: t.status };
}

export function toTaskRow(d: ViewDeps, t: TaskRecord): TaskRow {
  const url = refUrl(t.ref, d.checkout());
  const awaiting = d.store.tasks.isAwaitingApproval(t);
  const openChildren = d.store.tasks.children(t.handle).some((c) => c.closed_at === null);
  const hasSession = d.store.runs.forTask(t.handle).some((r) => r.session_id !== null);
  return {
    handle: t.handle,
    name: t.name,
    job: t.job,
    job_name: d.jobs.status(t.job).job?.settings.name ?? JOB_LABELS[t.job],
    ref: t.ref,
    ref_url: url,
    status: t.status,
    created_by: t.created_by,
    awaiting_approval: awaiting,
    updated_at: t.updated_at,
    notes_first_line: notesFirstLine(t.notes),
    actions: actionsFor(t, { awaiting, openChildren, hasSession, refUrl: url }),
  };
}

export function toRunSummary(r: RunRecord): RunSummary {
  let outcome: string | null = null;
  if (r.outcome !== null) {
    outcome = RUN_OUTCOME_TEXT[r.outcome];
    if (r.outcome_detail !== null && r.outcome_detail !== '') outcome = `${outcome}: ${r.outcome_detail}`;
  }
  return {
    host: r.host,
    started_at: r.started_at,
    ended_at: r.ended_at,
    cost_usd: r.cost_usd,
    outcome,
    job_commit: r.job_commit,
    job_folder_dirty: r.job_folder_dirty,
  };
}

export function toActionRecord(a: ActionRow): ActionRecord {
  return {
    at: a.at,
    action: a.action,
    target: a.target,
    result: a.result,
    reason: a.reason,
    run_started_at: a.run_started_at,
    detail: a.detail,
  };
}

export function toTaskDetail(d: ViewDeps, t: TaskRecord): TaskDetail {
  const parent = t.parent_handle === null ? undefined : d.store.tasks.find(t.parent_handle);
  return {
    task: toTaskRow(d, t),
    description: t.description,
    notes: t.notes,
    cost_usd: t.cost_usd,
    created_at: t.created_at,
    closed_at: t.closed_at,
    parent: parent === undefined ? null : toTaskLink(parent),
    children: d.store.tasks.children(t.handle).map(toTaskLink),
    runs: d.store.runs.forTask(t.handle).map(toRunSummary),
    outward_actions: d.store.actions.forTask(t.handle).map(toActionRecord),
  };
}

export type NextRunList = NextRuns['next_runs'];

export function toNextRuns(times: readonly Date[]): NextRunList {
  if (times.length > 3) throw new Error(`Expected at most 3 next runs, got ${times.length}`);
  return times.map((t) => t.toISOString()) as NextRunList;
}

export function toJobView(d: ViewDeps, key: JobKey, now: Date): JobView {
  const checkout = d.checkout();
  if (checkout === null) {
    throw new ApiRefusal('engine_error', 'Friday cannot read its settings file, so it cannot find the job folders.');
  }
  const s = d.jobs.status(key);
  const def = jobDefinition(key);
  const folder = jobFolder(checkout, key);
  const good = s.job?.settings ?? null;
  return {
    key,
    name: good?.name ?? JOB_LABELS[key],
    job_file: path.join(folder, 'job.md'),
    folder,
    settings:
      good === null
        ? null
        : {
            enabled: good.enabled,
            mode: good.mode,
            schedule: good.schedule,
            timezone: good.timezone,
            model: good.model,
            budget_usd: good.budget_usd,
          },
    editable_fields: [...editableFields(def)],
    next_runs: good === null ? [] : toNextRuns(jobNextRuns(good, now, 3)),
    problem: s.problem,
  };
}

export function allJobViews(d: ViewDeps, now: Date): JobView[] {
  return JOB_KEYS.map((k) => toJobView(d, k, now));
}

export function handledRange(q: HandledQuery, now: Date): { from: string; to: string; search: string | null } {
  const to = q.to ?? now.toISOString();
  const from = q.from ?? new Date(new Date(to).getTime() - HANDLED_DEFAULT_DAYS * DAY_MS).toISOString();
  if (from >= to) throw new ApiRefusal('invalid_value', 'The start of the range must be before its end.', '/from');
  const search = q.search?.trim() ?? '';
  return { from, to, search: search === '' ? null : search };
}
