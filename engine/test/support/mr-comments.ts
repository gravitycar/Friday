import path from 'node:path';
import { readFileSync } from 'node:fs';
import { createActionGate } from '../../src/actions/gate.js';
import { GENERATED_NOTE_LINE } from '../../src/actions/generated-note.js';
import { StaticModeSource } from '../../src/actions/mode-source.js';
import type { Discussion, Note } from '../../src/gitlab/types.js';
import { parseJobFile, type JobFile } from '../../src/jobs/job-file.js';
import { createLogger } from '../../src/log.js';
import { encodePromptValues } from '../../src/runs/prompt.js';
import type { PrecheckContext } from '../../src/scheduler/types.js';
import { DEFAULT_ENGINE_SETTINGS, type RepoConfig } from '../../src/settings/engine-settings.js';
import type { Store } from '../../src/store/index.js';
import { FakeGitLab, fakeClient, type FakeHandler } from './fake-gitlab.js';
import { testStore } from './store.js';

export const ION = 'metarouter/ion';
export const ROOST = 'metarouter/roost';
export const TESTS_PROJECT = 'mike.andersen/friday-tests';
export const SHA_A = 'a'.repeat(40);
export const MIKE = { id: 7, username: 'mike' };
export const ANA = { id: 9, username: 'ana' };

export const REPO_ROOT = path.resolve(import.meta.dirname, '../../../..');
export const MR_COMMENTS_JOB_FILE = path.join(REPO_ROOT, 'jobs', 'mr-comments', 'job.md');

export const ION_REPO: RepoConfig = { project: ION, default_branch: 'master', test_only: false };
export const ROOST_REPO: RepoConfig = { project: ROOST, default_branch: 'master', test_only: false };
export const TESTS_REPO: RepoConfig = { project: TESTS_PROJECT, default_branch: 'main', test_only: true };

export const fridayBody = (text: string): string => `${GENERATED_NOTE_LINE}\n\n${text}`;

export function note(
  id: number,
  author: { id: number; username: string },
  body: string,
  opts: Partial<Note> = {},
): Note {
  return {
    id,
    type: 'DiffNote',
    body,
    author,
    created_at: `2026-12-10T10:${String(id % 60).padStart(2, '0')}:00Z`,
    updated_at: '2026-12-10T10:00:00Z',
    system: false,
    resolvable: true,
    resolved: false,
    position: { new_path: 'src/audit.ts', new_line: 12 },
    ...opts,
  };
}

export function thread(id: string, notes: Note[], opts: { individual?: boolean; resolved?: boolean } = {}): Discussion {
  const marked = opts.resolved === true ? notes.map((n) => ({ ...n, resolved: true })) : notes;
  return { id, individual_note: opts.individual ?? false, notes: marked };
}

export interface CommentsMr {
  project?: string;
  iid: number;
  title?: string;
  draft?: boolean;
  sha?: string;
  discussions: Discussion[];
}

export interface CommentsState {
  mrs: CommentsMr[];
  failProject: string | null;
}

export function commentsRoutes(mrs: CommentsMr[] = []): { routes: [string, FakeHandler][]; state: CommentsState } {
  const state: CommentsState = { mrs, failProject: null };
  const projectOf = (p: string): string => decodeURIComponent(/^projects\/([^/]+)\//.exec(p)?.[1] ?? '');
  const mrBody = (project: string, m: CommentsMr) => ({
    id: m.iid + 1000,
    iid: m.iid,
    project_id: 1,
    title: m.title ?? `Change ${m.iid}`,
    description: null,
    state: 'opened',
    draft: m.draft ?? false,
    source_branch: `branch-${m.iid}`,
    target_branch: 'master',
    sha: m.sha ?? SHA_A,
    web_url: `https://gitlab.example.invalid/${project}/-/merge_requests/${m.iid}`,
    author: MIKE,
    reviewers: [],
    labels: [],
    has_conflicts: false,
    detailed_merge_status: 'mergeable',
    updated_at: '2026-12-14T10:00:00Z',
    diff_refs: { base_sha: 'c'.repeat(40), head_sha: m.sha ?? SHA_A, start_sha: 'c'.repeat(40) },
    head_pipeline: null,
    merge_error: null,
    rebase_in_progress: false,
  });
  const routes: [string, FakeHandler][] = [
    [
      'GET ^projects/[^/]+/merge_requests$',
      (req) => {
        const project = projectOf(req.path);
        if (state.failProject === project) throw new Error(`GitLab is down for ${project}`);
        return state.mrs.filter((m) => (m.project ?? ION) === project).map((m) => mrBody(project, m));
      },
    ],
    [
      'GET ^projects/[^/]+/merge_requests/\\d+/discussions$',
      (req) => {
        const project = projectOf(req.path);
        const iid = Number(/merge_requests\/(\d+)\/discussions$/.exec(req.path)?.[1]);
        return state.mrs.find((m) => (m.project ?? ION) === project && m.iid === iid)?.discussions ?? [];
      },
    ],
    [
      'GET ^projects/[^/]+/merge_requests/\\d+/discussions/[0-9a-f]+$',
      (req) => {
        const project = projectOf(req.path);
        const iid = Number(/merge_requests\/(\d+)\/discussions\//.exec(req.path)?.[1]);
        const id = /discussions\/([0-9a-f]+)$/.exec(req.path)?.[1];
        const hit = state.mrs
          .find((m) => (m.project ?? ION) === project && m.iid === iid)
          ?.discussions.find((d) => d.id === id);
        return hit ?? FakeGitLab.reply(404, { message: '404 Not found' });
      },
    ],
    [
      'GET ^projects/[^/]+/merge_requests/\\d+/notes/\\d+$',
      (req) => ({ id: Number(/notes\/(\d+)$/.exec(req.path)?.[1]) }),
    ],
    ['GET ^projects/[^/]+/merge_requests/\\d+/notes/\\d+/award_emoji$', () => []],
    ['POST ^projects/[^/]+/merge_requests/\\d+/notes/\\d+/award_emoji$', () => FakeGitLab.reply(201, { id: 5 })],
    ['POST ^projects/[^/]+/merge_requests/\\d+/discussions/[0-9a-f]+/notes$', () => FakeGitLab.reply(201, { id: 91 })],
    ['PUT ^projects/[^/]+/merge_requests/\\d+/discussions/[0-9a-f]+$', () => ({ id: 'x' })],
  ];
  return { routes, state };
}

export function commentsGitLab(mrs: CommentsMr[] = []): { fake: FakeGitLab; state: CommentsState } {
  const { routes, state } = commentsRoutes(mrs);
  return { fake: new FakeGitLab(routes, { unmatched: 'throw' }), state };
}

export function loadMrCommentsJob(): JobFile {
  const text = readFileSync(MR_COMMENTS_JOB_FILE, 'utf8');
  const result = parseJobFile('mr-comments', text, {
    folder: path.dirname(MR_COMMENTS_JOB_FILE),
    file: MR_COMMENTS_JOB_FILE,
  });
  if (!result.ok) throw new Error(`mr-comments job.md does not parse: ${JSON.stringify(result.problems)}`);
  return result.job;
}

export function commentsCtx(opts: {
  fake: FakeGitLab;
  store?: Store;
  repos?: readonly RepoConfig[];
  signal?: AbortSignal;
}): { ctx: PrecheckContext; store: Store; job: JobFile } {
  const store = opts.store ?? testStore().store;
  const client = fakeClient(opts.fake);
  const job = loadMrCommentsJob();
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
        rebases: 'live',
        'ad-hoc': 'live',
      }),
    }),
    me: MIKE,
    repos: opts.repos ?? DEFAULT_ENGINE_SETTINGS.repos.filter((r) => r.project !== TESTS_PROJECT),
    store,
    now: new Date('2026-12-14T18:00:00.000Z'),
    signal: opts.signal ?? new AbortController().signal,
    log: createLogger({ name: 'test', level: 'debug', sink: () => undefined }),
  };
  return { ctx, store, job };
}

export const SORT_REF = 'metarouter/ion!5';

export function sortValues(threadIds: readonly string[], over: Record<string, string> = {}): Record<string, string> {
  return {
    mr_url: 'https://gitlab.example.invalid/metarouter/ion/-/merge_requests/5',
    head_sha: SHA_A,
    source_branch: 'feat',
    target_branch: 'master',
    role: 'sort',
    threads: threadIds.map((t) => `Thread ${t} (on src/a.ts line 1)`).join('\n\n'),
    thread_ids: threadIds.join(','),
    fix_plan: 'none',
    ...over,
  };
}

export function sortParent(
  store: Store,
  threadIds: readonly string[],
  over: { ref?: string; values?: Record<string, string> } = {},
) {
  return store.tasks.create({
    job: 'mr-comments',
    ref: over.ref ?? SORT_REF,
    subject: 'review threads',
    created_by: 'job',
    prompt: encodePromptValues(sortValues(threadIds, over.values)),
  });
}
