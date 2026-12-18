import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createActionGate } from '../../src/actions/gate.js';
import { StaticModeSource } from '../../src/actions/mode-source.js';
import { parseJobFile, type JobFile } from '../../src/jobs/job-file.js';
import { createLogger } from '../../src/log.js';
import type { PrecheckContext } from '../../src/scheduler/types.js';
import { DEFAULT_ENGINE_SETTINGS, type RepoConfig } from '../../src/settings/engine-settings.js';
import type { Store } from '../../src/store/index.js';
import { FakeGitLab, fakeClient, type FakeHandler } from './fake-gitlab.js';
import { testStore } from './store.js';

export const ION = 'metarouter/ion';
export const ROOST = 'metarouter/roost';
export const TESTS_REPO = 'mike.andersen/friday-tests';
export const SHA_A = 'a'.repeat(40);
export const SHA_B = 'b'.repeat(40);
export const BASE = 'c'.repeat(40);
export const REPO_ROOT = path.resolve(import.meta.dirname, '../../../..');
export const REVIEWS_JOB_FILE = path.join(REPO_ROOT, 'jobs', 'reviews', 'job.md');

export interface ReviewMr {
  project?: string;
  iid: number;
  sha: string;
  title?: string;
  draft?: boolean;
  author?: number;
  reviewers?: number[];
  noDiffRefs?: boolean;
}

export interface ReviewNote {
  id: number;
  updated_at?: string;
  system?: boolean;
  body?: string;
}

export interface ReviewGitLabState {
  mrs: ReviewMr[];
  notes: Record<number, ReviewNote[]>;
  mergeBases: Record<string, string | 404>;
  failProject?: string;
}

const user = (id: number): { id: number; username: string } => ({ id, username: id === 7 ? 'mike' : 'ana' });

export function reviewGitLab(
  init: { mrs?: ReviewMr[]; mergeBases?: Record<string, string | 404>; failProject?: string } = {},
): { fake: FakeGitLab; state: ReviewGitLabState } {
  const state: ReviewGitLabState = { mrs: init.mrs ?? [], notes: {}, mergeBases: init.mergeBases ?? {} };
  if (init.failProject !== undefined) state.failProject = init.failProject;
  const projectOf = (p: string): string => decodeURIComponent(/^projects\/([^/]+)\//.exec(p)?.[1] ?? '');
  const body = (project: string, m: ReviewMr): Record<string, unknown> => ({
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
    author: user(m.author ?? 3),
    reviewers: (m.reviewers ?? [7]).map(user),
    labels: [],
    has_conflicts: false,
    detailed_merge_status: 'mergeable',
    updated_at: '2026-12-14T10:00:00Z',
    diff_refs: m.noDiffRefs ? null : { base_sha: BASE, head_sha: m.sha, start_sha: BASE },
    head_pipeline: null,
    merge_error: null,
  });
  const routes: [string, FakeHandler][] = [
    [
      'GET ^projects/[^/]+/merge_requests$',
      (req) => {
        const project = projectOf(req.path);
        if (state.failProject === project) return FakeGitLab.reply(500, { message: 'boom' });
        const reviewer = req.query.find(([k]) => k === 'reviewer_id')?.[1];
        return state.mrs
          .filter((m) => (m.project ?? ION) === project)
          .filter((m) => reviewer === undefined || (m.reviewers ?? [7]).map(String).includes(String(reviewer)))
          .map((m) => body(project, m));
      },
    ],
    [
      'GET ^projects/[^/]+/merge_requests/\\d+$',
      (req) => {
        const project = projectOf(req.path);
        const iid = Number(/merge_requests\/(\d+)$/.exec(req.path)?.[1]);
        const m = state.mrs.find((x) => (x.project ?? ION) === project && x.iid === iid);
        return m ? body(project, m) : FakeGitLab.reply(404, { message: '404 Not found' });
      },
    ],
    [
      'GET ^projects/[^/]+/merge_requests/\\d+/discussions$',
      (req) => {
        const iid = Number(/merge_requests\/(\d+)\/discussions$/.exec(req.path)?.[1]);
        return (state.notes[iid] ?? []).map((n) => ({
          id: `d${n.id}`,
          individual_note: true,
          notes: [
            {
              id: n.id,
              type: null,
              body: n.body ?? 'a comment',
              author: user(3),
              created_at: '2026-12-14T10:00:00Z',
              updated_at: n.updated_at ?? '2026-12-14T10:00:00Z',
              system: n.system ?? false,
              resolvable: true,
            },
          ],
        }));
      },
    ],
    [
      'GET ^projects/[^/]+/repository/merge_base$',
      (req) => {
        const first = req.query.find(([k]) => k === 'refs[]')?.[1] ?? '';
        const answer = state.mergeBases[first];
        if (answer === undefined || answer === 404) return FakeGitLab.reply(404, { message: '404 Not found' });
        return { id: answer };
      },
    ],
  ];
  return { fake: new FakeGitLab(routes, { unmatched: 'throw' }), state };
}

export function loadShippedReviewsJob(): JobFile {
  const text = readFileSync(REVIEWS_JOB_FILE, 'utf8');
  const result = parseJobFile('reviews', text, { folder: path.dirname(REVIEWS_JOB_FILE), file: REVIEWS_JOB_FILE });
  if (!result.ok) throw new Error(`reviews job.md does not parse: ${JSON.stringify(result.problems)}`);
  return result.job;
}

export function loadReviewsJob(mode: 'live' | 'dry-run' = 'dry-run'): JobFile {
  const text = [
    '---',
    'name: Reviews',
    'enabled: true',
    `mode: ${mode}`,
    'schedule: "*/30 7-17 * * 1-5"',
    'timezone: America/Los_Angeles',
    'model: opus',
    'budget_usd: 5',
    'options: {review_effort: high}',
    '---',
    'Review {{task_ref}} ({{mr_url}}) at {{head_sha}}, scope {{review_scope}}, last {{last_reviewed_sha}}.',
    '',
  ].join('\n');
  const file = path.join(REPO_ROOT, 'fixtures', 'reviews', 'job.md');
  const result = parseJobFile('reviews', text, { folder: path.dirname(file), file });
  if (!result.ok) throw new Error(`the reviews fixture job does not parse: ${JSON.stringify(result.problems)}`);
  return result.job;
}

export function reviewsCtx(opts: {
  fake: FakeGitLab;
  store?: Store;
  repos?: readonly RepoConfig[];
  signal?: AbortSignal;
}): { ctx: PrecheckContext; store: Store; lines: Record<string, unknown>[] } {
  const store = opts.store ?? testStore().store;
  const client = fakeClient(opts.fake);
  const lines: Record<string, unknown>[] = [];
  const ctx: PrecheckContext = {
    job: loadReviewsJob(),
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
    repos: opts.repos ?? DEFAULT_ENGINE_SETTINGS.repos,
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

export async function fakePluginInstall(
  home: string,
  opts: { skillText?: string } = {},
): Promise<{ pluginRoot: string; skillDir: string }> {
  const pluginRoot = path.join(home, '.claude', 'plugins', 'cache', 'metarouter', 'metarouter-claude-plugin', '0.22.1');
  const skillDir = path.join(pluginRoot, 'skills', 'code-reviewer-metarouter');
  await fs.mkdir(path.join(skillDir, 'scripts'), { recursive: true });
  await fs.mkdir(path.join(skillDir, 'tests'), { recursive: true });
  await fs.mkdir(path.join(skillDir, '__pycache__'), { recursive: true });
  await fs.mkdir(path.join(pluginRoot, 'lib'), { recursive: true });
  await fs.writeFile(
    path.join(skillDir, 'SKILL.md'),
    opts.skillText ?? '---\nname: code-reviewer-metarouter\ndescription: Review code.\n---\nBody\n',
  );
  await fs.writeFile(path.join(skillDir, 'scripts', 'review_diff.py'), 'print("x")\n');
  await fs.writeFile(path.join(skillDir, 'tests', 't.py'), 'x\n');
  await fs.writeFile(path.join(skillDir, '__pycache__', 'a.pyc'), 'x');
  await fs.writeFile(path.join(skillDir, 'scripts', 'cached.pyc'), 'x');
  await fs.writeFile(path.join(pluginRoot, 'lib', 'x.py'), 'X = 1\n');
  await fs.symlink('../../lib', path.join(skillDir, 'lib'));
  await fs.writeFile(
    path.join(home, '.claude', 'plugins', 'installed_plugins.json'),
    JSON.stringify({
      version: 2,
      plugins: {
        'metarouter-claude-plugin@metarouter': [{ scope: 'user', installPath: pluginRoot, version: '0.22.1' }],
      },
    }),
  );
  return { pluginRoot, skillDir };
}
