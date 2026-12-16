import path from 'node:path';
import { readFileSync } from 'node:fs';
import { createActionGate } from '../../src/actions/gate.js';
import { StaticModeSource } from '../../src/actions/mode-source.js';
import type { JobMode } from '../../src/api/contract.js';
import { parseJobFile, type JobFile } from '../../src/jobs/job-file.js';
import { rebasesChecks } from '../../src/jobs/rebases/checks.js';
import { createRebasesPrecheck } from '../../src/jobs/rebases/precheck.js';
import { createLogger } from '../../src/log.js';
import { applyFindings } from '../../src/scheduler/findings.js';
import type { ApplyResult } from '../../src/scheduler/findings.js';
import type { Clock, PrecheckContext } from '../../src/scheduler/types.js';
import { DEFAULT_ENGINE_SETTINGS, type RepoConfig } from '../../src/settings/engine-settings.js';
import type { Store } from '../../src/store/index.js';
import { FakeGitLab, fakeClient, type FakeHandler } from './fake-gitlab.js';
import { ION, ROOST, MIKE, TESTS_PROJECT } from './mr-comments.js';
import { testStore } from './store.js';

export { ION, ROOST, MIKE };
export const REBASES_JOB_FILE = path.resolve(import.meta.dirname, '../../../..', 'jobs', 'rebases', 'job.md');

export const sha = (c: string): string => c.repeat(40);
export const SHA_OLD = sha('a');
export const SHA_NEW = sha('b');

export interface RebaseMr {
  project?: string;
  iid: number;
  title?: string;
  draft?: boolean;
  sha?: string;
  source_branch?: string;
  target_branch?: string;
  has_conflicts?: boolean;
  status?: string;
  merge_status?: string;
  merge_error?: string | null;
  rebase_in_progress?: boolean;
  state?: string;
}

export const mr = (iid: number, over: Omit<RebaseMr, 'iid'> = {}): RebaseMr => ({ iid, ...over });

export const conflicting = (iid: number, over: Omit<RebaseMr, 'iid'> = {}): RebaseMr =>
  mr(iid, { has_conflicts: true, status: 'conflict', ...over });

export type DetailStep = Partial<RebaseMr> | 'throw';

export interface RebasesState {
  mrs: RebaseMr[];
  details: Map<string, DetailStep[]>;
  failList: string | null;
  rebasePuts: string[];
}

function body(project: string, m: RebaseMr) {
  const head = m.sha ?? SHA_OLD;
  return {
    id: m.iid + 1000,
    iid: m.iid,
    project_id: project === ION ? 1 : 2,
    source_project_id: project === ION ? 1 : 2,
    title: m.title ?? `Change ${m.iid}`,
    description: null,
    state: m.state ?? 'opened',
    draft: m.draft ?? false,
    source_branch: m.source_branch ?? `feat-${m.iid}`,
    target_branch: m.target_branch ?? 'master',
    sha: head,
    web_url: `https://gitlab.example.invalid/${project}/-/merge_requests/${m.iid}`,
    author: MIKE,
    reviewers: [],
    labels: [],
    has_conflicts: m.has_conflicts ?? false,
    detailed_merge_status: m.status ?? 'mergeable',
    ...(m.merge_status === undefined ? {} : { merge_status: m.merge_status }),
    updated_at: '2026-12-14T10:00:00Z',
    diff_refs: { base_sha: sha('c'), head_sha: head, start_sha: sha('c') },
    head_pipeline: null,
    merge_error: m.merge_error ?? null,
    rebase_in_progress: m.rebase_in_progress ?? false,
  };
}

export function rebasesRoutes(mrs: RebaseMr[] = []): { routes: [string, FakeHandler][]; state: RebasesState } {
  const state: RebasesState = { mrs, details: new Map(), failList: null, rebasePuts: [] };
  const projectOf = (p: string): string => decodeURIComponent(/^projects\/([^/]+)\//.exec(p)?.[1] ?? '');
  const iidOf = (p: string): number => Number(/merge_requests\/(\d+)/.exec(p)?.[1]);
  const find = (project: string, iid: number): RebaseMr | undefined =>
    state.mrs.find((m) => (m.project ?? ION) === project && m.iid === iid);
  const routes: [string, FakeHandler][] = [
    [
      'GET ^projects/[^/]+/merge_requests$',
      (req) => {
        const project = projectOf(req.path);
        if (state.failList === project) throw new Error(`GitLab is down for ${project}`);
        return state.mrs.filter((m) => (m.project ?? ION) === project).map((m) => body(project, m));
      },
    ],
    [
      'GET ^projects/[^/]+/merge_requests/\\d+$',
      (req) => {
        const project = projectOf(req.path);
        const iid = iidOf(req.path);
        const base = find(project, iid);
        if (base === undefined) return FakeGitLab.reply(404, { message: '404 Not found' });
        const key = `${project}!${iid}`;
        const steps = state.details.get(key);
        if (steps === undefined || steps.length === 0) return body(project, base);
        const step = steps.length > 1 ? (steps.shift() as DetailStep) : (steps[0] as DetailStep);
        if (step === 'throw') throw new Error(`GitLab 500 on ${key}`);
        return body(project, { ...base, ...step });
      },
    ],
    [
      'PUT ^projects/[^/]+/merge_requests/\\d+/rebase$',
      (req) => {
        state.rebasePuts.push(`${projectOf(req.path)}!${iidOf(req.path)}`);
        return FakeGitLab.reply(202, { rebase_in_progress: true });
      },
    ],
  ];
  return { routes, state };
}

export function rebasesGitLab(mrs: RebaseMr[] = []): { fake: FakeGitLab; state: RebasesState } {
  const { routes, state } = rebasesRoutes(mrs);
  return { fake: new FakeGitLab(routes, { unmatched: 'throw' }), state };
}

export function detailSteps(state: RebasesState, ref: string, steps: DetailStep[]): void {
  state.details.set(ref, steps);
}

export function loadRebasesJob(): JobFile {
  const text = readFileSync(REBASES_JOB_FILE, 'utf8');
  const result = parseJobFile('rebases', text, { folder: path.dirname(REBASES_JOB_FILE), file: REBASES_JOB_FILE });
  if (!result.ok) throw new Error(`rebases job.md does not parse: ${JSON.stringify(result.problems)}`);
  return result.job;
}

export const DEFAULT_REBASE_REPOS: readonly RepoConfig[] = DEFAULT_ENGINE_SETTINGS.repos.filter(
  (r) => r.project !== TESTS_PROJECT,
);

export function rebasesCtx(opts: {
  fake: FakeGitLab;
  store?: Store;
  mode?: JobMode;
  repos?: readonly RepoConfig[];
  signal?: AbortSignal;
}): { ctx: PrecheckContext; store: Store; job: JobFile } {
  const store = opts.store ?? testStore().store;
  const client = fakeClient(opts.fake);
  const mode = opts.mode ?? 'live';
  const job = loadRebasesJob();
  const ctx: PrecheckContext = {
    job,
    gitlab: client.reader(),
    gate: createActionGate({
      store,
      gitlab: client,
      modes: new StaticModeSource({
        reviews: 'live',
        'mr-comments': 'live',
        pipelines: 'live',
        rebases: mode,
        'ad-hoc': 'live',
      }),
      checks: { rebases: rebasesChecks },
    }),
    me: MIKE,
    repos: opts.repos ?? DEFAULT_REBASE_REPOS,
    store,
    now: new Date('2026-12-14T16:00:00.000Z'),
    signal: opts.signal ?? new AbortController().signal,
    log: createLogger({ name: 'test', level: 'debug', sink: () => undefined }),
  };
  return { ctx, store, job };
}

export interface SleepRig {
  sleep: Clock['sleep'];
  calls: number[];
}

export function instantSleep(onSleep?: (n: number) => void): SleepRig {
  const calls: number[] = [];
  return {
    calls,
    sleep: (ms) => {
      calls.push(ms);
      onSleep?.(calls.length);
      return Promise.resolve();
    },
  };
}

export async function runRebases(
  c: { ctx: PrecheckContext; store: Store; job: JobFile },
  sleep: Clock['sleep'] = instantSleep().sleep,
): Promise<{ applied: ApplyResult; findings: number }> {
  const result = await createRebasesPrecheck({ sleep })(c.ctx);
  const applied = applyFindings(c.store, c.job, c.ctx.repos, result.findings);
  await result.after?.(applied.recorded, c.ctx);
  return { applied, findings: result.findings.length };
}

export const rowsOf = (store: Store, handle: string): string[] =>
  store.actions.forTask(handle).map((a) => `${a.action}:${a.result}`);
