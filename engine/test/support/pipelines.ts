import path from 'node:path';
import { readFileSync } from 'node:fs';
import { createActionGate } from '../../src/actions/gate.js';
import { StaticModeSource } from '../../src/actions/mode-source.js';
import { parseJobFile, type JobFile } from '../../src/jobs/job-file.js';
import { createLogger } from '../../src/log.js';
import type { PrecheckContext } from '../../src/scheduler/types.js';
import { DEFAULT_ENGINE_SETTINGS, type RepoConfig } from '../../src/settings/engine-settings.js';
import type { Store } from '../../src/store/index.js';
import type { FakeHandler } from './fake-gitlab.js';
import { FakeGitLab, fakeClient } from './fake-gitlab.js';
import { testStore } from './store.js';

export const SHA_A = 'a'.repeat(40);
export const SHA_B = 'b'.repeat(40);
export const ION = 'metarouter/ion';
export const ROOST = 'metarouter/roost';

export const REPO_ROOT = path.resolve(import.meta.dirname, '../../../..');
export const PIPELINES_JOB_FILE = path.join(REPO_ROOT, 'jobs', 'pipelines', 'job.md');

export interface MrSpec {
  project?: string;
  iid: number;
  sha: string;
  title?: string;
  draft?: boolean;
  author?: number;
  headPipeline?: number | null;
}

export interface PipelineSpec {
  id: number;
  sha: string;
  status: string;
  ref?: string;
}

export interface JobSpec {
  id: number;
  name: string;
  status: string;
  stage?: string;
  allow_failure?: boolean;
  failure_reason?: string;
}

export interface PipelineState {
  mrs: MrSpec[];
  pipelines: Record<string, PipelineSpec[]>;
  jobs: Record<number, JobSpec[]>;
  traces: Record<number, string>;
  retried: number[];
  nextJobId: number;
}

export interface PipelineGitLabSpec {
  mrs?: MrSpec[];
  pipelines?: Record<string, PipelineSpec[]>;
  jobs?: Record<number, JobSpec[]>;
  traces?: Record<number, string>;
  retryResult?: 'fails-again' | 'succeeds';
  extraRoutes?: [string, FakeHandler][];
}

const mrKey = (project: string, iid: number): string => `${project}!${iid}`;

export function pipelineRoutes(spec: PipelineGitLabSpec = {}): {
  routes: [string, FakeHandler][];
  state: PipelineState;
} {
  const state: PipelineState = {
    mrs: spec.mrs ?? [],
    pipelines: spec.pipelines ?? {},
    jobs: spec.jobs ?? {},
    traces: spec.traces ?? {},
    retried: [],
    nextJobId: 1000,
  };
  const projectOf = (path: string): string => decodeURIComponent(/^projects\/([^/]+)\//.exec(path)?.[1] ?? '');
  const idOf = (path: string, re: RegExp): number => Number(re.exec(path)?.[1]);
  const user = (id: number) => ({ id, username: id === 7 ? 'mike' : 'other' });
  const pipelineBody = (project: string, iid: number, p: PipelineSpec) => ({
    id: p.id,
    status: p.status,
    sha: p.sha,
    ref: p.ref ?? `branch-${iid}`,
    web_url: `https://gitlab.example.invalid/${project}/-/pipelines/${p.id}`,
    created_at: '2026-12-14T10:00:00Z',
  });
  const headPipelineOf = (project: string, m: MrSpec) => {
    const all = state.pipelines[mrKey(project, m.iid)] ?? [];
    if (m.headPipeline === null) return null;
    const hit =
      m.headPipeline === undefined
        ? all.filter((p) => p.sha === m.sha).sort((a, b) => b.id - a.id)[0]
        : all.find((p) => p.id === m.headPipeline);
    return hit ? pipelineBody(project, m.iid, hit) : null;
  };
  const mrBody = (project: string, m: MrSpec) => ({
    id: m.iid + 1000,
    iid: m.iid,
    project_id: 1,
    title: m.title ?? `Change ${m.iid}`,
    description: null,
    state: 'opened',
    draft: m.draft ?? false,
    source_branch: `branch-${m.iid}`,
    target_branch: 'master',
    sha: m.sha,
    web_url: `https://gitlab.example.invalid/${project}/-/merge_requests/${m.iid}`,
    author: user(m.author ?? 7),
    reviewers: [],
    labels: [],
    has_conflicts: false,
    detailed_merge_status: 'mergeable',
    updated_at: '2026-12-14T10:00:00Z',
    diff_refs: { base_sha: 'c'.repeat(40), head_sha: m.sha, start_sha: 'c'.repeat(40) },
    head_pipeline: headPipelineOf(project, m),
    merge_error: null,
    rebase_in_progress: false,
  });
  const findMr = (project: string, iid: number): MrSpec | undefined =>
    state.mrs.find((m) => (m.project ?? ION) === project && m.iid === iid);
  const allJobs = (): { pipelineId: number; job: JobSpec }[] =>
    Object.entries(state.jobs).flatMap(([pid, list]) => list.map((job) => ({ pipelineId: Number(pid), job })));
  const pipelineById = (id: number): PipelineSpec | undefined =>
    Object.values(state.pipelines)
      .flat()
      .find((p) => p.id === id);

  const routes: [string, FakeHandler][] = [
    ...(spec.extraRoutes ?? []),
    [
      'GET ^projects/[^/]+/merge_requests$',
      (req) => {
        const project = projectOf(req.path);
        const author = req.query.find(([k]) => k === 'author_id')?.[1];
        return state.mrs
          .filter((m) => (m.project ?? ION) === project)
          .filter((m) => author === undefined || String(m.author ?? 7) === String(author))
          .map((m) => mrBody(project, m));
      },
    ],
    [
      'GET ^projects/[^/]+/merge_requests/\\d+$',
      (req) => {
        const project = projectOf(req.path);
        const m = findMr(project, idOf(req.path, /merge_requests\/(\d+)$/));
        return m ? mrBody(project, m) : FakeGitLab.reply(404, { message: '404 Not found' });
      },
    ],
    [
      'GET ^projects/[^/]+/merge_requests/\\d+/pipelines$',
      (req) => {
        const project = projectOf(req.path);
        const iid = idOf(req.path, /merge_requests\/(\d+)\/pipelines$/);
        return (state.pipelines[mrKey(project, iid)] ?? []).map((p) => pipelineBody(project, iid, p));
      },
    ],
    [
      'GET ^projects/[^/]+/pipelines/\\d+/jobs$',
      (req) => {
        const project = projectOf(req.path);
        const list = state.jobs[idOf(req.path, /pipelines\/(\d+)\/jobs$/)] ?? [];
        return list.map((j) => ({
          id: j.id,
          name: j.name,
          stage: j.stage ?? 'test',
          status: j.status,
          allow_failure: j.allow_failure ?? false,
          ...(j.failure_reason === undefined ? {} : { failure_reason: j.failure_reason }),
          web_url: `https://gitlab.example.invalid/${project}/-/jobs/${j.id}`,
          created_at: '2026-12-14T10:00:00Z',
        }));
      },
    ],
    ['GET ^projects/[^/]+/jobs/\\d+/trace$', (req) => state.traces[idOf(req.path, /jobs\/(\d+)\/trace$/)] ?? ''],
    [
      'GET ^projects/[^/]+/jobs/\\d+$',
      (req) => {
        const id = idOf(req.path, /jobs\/(\d+)$/);
        const hit = allJobs().find((e) => e.job.id === id);
        const pipeline = hit ? pipelineById(hit.pipelineId) : undefined;
        if (!hit || !pipeline) return FakeGitLab.reply(404, { message: '404 Not found' });
        return {
          id,
          name: hit.job.name,
          status: hit.job.status,
          pipeline: { id: pipeline.id, sha: pipeline.sha, ref: 'r' },
        };
      },
    ],
    [
      'POST ^projects/[^/]+/jobs/\\d+/retry$',
      (req) => {
        const id = idOf(req.path, /jobs\/(\d+)\/retry$/);
        state.retried.push(id);
        const hit = allJobs().find((e) => e.job.id === id);
        const newId = state.nextJobId++;
        if (hit) {
          const list = state.jobs[hit.pipelineId] ?? [];
          list.push({ ...hit.job, id: newId, status: spec.retryResult === 'succeeds' ? 'success' : 'failed' });
          state.jobs[hit.pipelineId] = list;
        }
        return FakeGitLab.reply(201, { id: newId });
      },
    ],
  ];
  return { routes, state };
}

export function pipelineGitLab(spec: PipelineGitLabSpec = {}): { fake: FakeGitLab; state: PipelineState } {
  const { routes, state } = pipelineRoutes(spec);
  return { fake: new FakeGitLab(routes, { unmatched: 'throw' }), state };
}

export function loadPipelinesJob(): JobFile {
  const text = readFileSync(PIPELINES_JOB_FILE, 'utf8');
  const result = parseJobFile('pipelines', text, {
    folder: path.dirname(PIPELINES_JOB_FILE),
    file: PIPELINES_JOB_FILE,
  });
  if (!result.ok) throw new Error(`pipelines job.md does not parse: ${JSON.stringify(result.problems)}`);
  return result.job;
}

export function pipelinesCtx(opts: {
  fake: FakeGitLab;
  store?: Store;
  repos?: readonly RepoConfig[];
  signal?: AbortSignal;
  job?: JobFile;
}): { ctx: PrecheckContext; store: Store; lines: Record<string, unknown>[] } {
  const store = opts.store ?? testStore().store;
  const client = fakeClient(opts.fake);
  const lines: Record<string, unknown>[] = [];
  const ctx: PrecheckContext = {
    job: opts.job ?? loadPipelinesJob(),
    gitlab: client.reader(),
    gate: createActionGate({
      store,
      gitlab: client,
      modes: new StaticModeSource({
        reviews: 'live',
        'mr-comments': 'live',
        pipelines: 'live',
        rebases: 'live',
        'ad-hoc': 'live',
      }),
    }),
    me: { id: 7, username: 'mike' },
    repos: opts.repos ?? DEFAULT_ENGINE_SETTINGS.repos.filter((r) => r.project !== 'mike.andersen/friday-tests'),
    store,
    now: new Date('2026-12-14T18:00:00.000Z'),
    signal: opts.signal ?? new AbortController().signal,
    log: createLogger({
      name: 'test',
      level: 'debug',
      sink: (l) => lines.push(JSON.parse(l) as Record<string, unknown>),
    }),
  };
  return { ctx, store, lines };
}
