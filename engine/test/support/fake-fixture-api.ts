import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertFixturePath, FixtureApiError, type FixtureApi } from '../../scripts/friday-tests/api.js';
import { defaultRepoRoot, projectPath } from '../../scripts/friday-tests/config.js';
import { directorySnapshot } from '../../scripts/friday-tests/snapshot.js';
import type { SeedDeps } from '../../scripts/friday-tests/seed.js';
import { runCommandOk } from '../../src/exec.js';
import { DEFAULT_ENGINE_SETTINGS } from '../../src/settings/engine-settings.js';

export const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Fixture Test',
  GIT_AUTHOR_EMAIL: 'fixture@example.com',
  GIT_COMMITTER_NAME: 'Fixture Test',
  GIT_COMMITTER_EMAIL: 'fixture@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
};

export interface BranchState {
  has_conflicts: boolean;
  detailed_merge_status: string;
}

export interface FakeMr {
  iid: number;
  title: string;
  source_branch: string;
  target_branch: string;
  web_url: string;
  labels: string[];
  draft: boolean;
  state: string;
  has_conflicts: boolean;
  detailed_merge_status: string;
  diff_refs: { base_sha: string; start_sha: string; head_sha: string } | null;
  reviewers: { id: number }[];
}

export interface FakeOptions {
  me?: { id: number; username: string };
  project?: Record<string, unknown>;
  members?: { id: number; username: string; access_level: number }[];
  headOf?: (branch: string) => Promise<string>;
  stateFor?: (branch: string) => BranchState;
  neverSettle?: boolean;
  individualNote?: boolean;
  failDelete?: ReadonlySet<number>;
}

export interface Call {
  method: string;
  path: string;
  body?: unknown;
}

export interface FakeFixtureApi extends FixtureApi {
  calls: Call[];
  mrs: FakeMr[];
  discussions: Map<
    number,
    { individual_note: boolean; notes: { resolvable: boolean; resolved: boolean }[]; body: unknown }[]
  >;
  project: Record<string, unknown>;
}

export function fakeFixtureApi(opts: FakeOptions = {}): FakeFixtureApi {
  const me = opts.me ?? { id: 7, username: 'mike.andersen' };
  const project: Record<string, unknown> = {
    id: 90268863,
    path_with_namespace: 'mike.andersen/friday-tests',
    visibility: 'private',
    default_branch: 'main',
    merge_method: 'rebase_merge',
    ssh_url_to_repo: 'git@gitlab.com:mike.andersen/friday-tests.git',
    http_url_to_repo: 'https://gitlab.com/mike.andersen/friday-tests.git',
    ...opts.project,
  };
  const members = opts.members ?? [{ id: me.id, username: me.username, access_level: 50 }];
  const calls: Call[] = [];
  const mrs: FakeMr[] = [];
  const discussions: FakeFixtureApi['discussions'] = new Map();
  const base = projectPath();

  const request = async (method: string, apiPath: string, body?: Record<string, unknown>): Promise<unknown> => {
    assertFixturePath(method, apiPath);
    calls.push({ method, path: apiPath, ...(body === undefined ? {} : { body }) });
    if (apiPath === 'user') return me;
    const rest = apiPath.slice(base.length).split('?')[0] as string;
    if (rest === '') {
      if (method === 'PUT') Object.assign(project, body);
      return project;
    }
    if (rest === '/members/all') return members;
    if (rest === '/merge_requests') {
      if (method === 'POST') {
        const iid = mrs.length + 1;
        const source = body?.['source_branch'] as string;
        const state = opts.stateFor?.(source) ?? { has_conflicts: false, detailed_merge_status: 'mergeable' };
        const head = opts.headOf ? await opts.headOf(source) : `head${iid}`;
        const mr: FakeMr = {
          iid,
          title: body?.['title'] as string,
          source_branch: source,
          target_branch: body?.['target_branch'] as string,
          web_url: `https://gitlab.example/mr/${iid}`,
          labels: ((body?.['labels'] as string | undefined) ?? '').split(',').filter((l) => l !== ''),
          draft: false,
          state: 'opened',
          ...state,
          diff_refs: opts.neverSettle ? null : { base_sha: `base${iid}`, start_sha: `start${iid}`, head_sha: head },
          reviewers: ((body?.['reviewer_ids'] as number[] | undefined) ?? []).map((id) => ({ id })),
        };
        mrs.push(mr);
        return mr;
      }
      const wantLabel = /labels=([^&]+)/.exec(apiPath)?.[1];
      return mrs.filter((m) => m.state === 'opened' && (wantLabel === undefined || m.labels.includes(wantLabel)));
    }
    const m = /^\/merge_requests\/(\d+)(\/discussions)?$/.exec(rest);
    if (!m) throw new FixtureApiError(method, apiPath, 'fake has no such route');
    const iid = Number(m[1]);
    const mr = mrs.find((x) => x.iid === iid);
    if (!mr) throw new FixtureApiError(method, apiPath, '404 Not Found');
    if (m[2]) {
      const list = discussions.get(iid) ?? [];
      if (method === 'POST') {
        const created = {
          individual_note: opts.individualNote ?? false,
          notes: [{ resolvable: !(opts.individualNote ?? false), resolved: false }],
          body,
        };
        list.push(created);
        discussions.set(iid, list);
        return created;
      }
      return list;
    }
    if (method === 'DELETE') {
      if (opts.failDelete?.has(iid)) throw new FixtureApiError(method, apiPath, '500 failure');
      mrs.splice(mrs.indexOf(mr), 1);
      return null;
    }
    return mr;
  };

  return {
    calls,
    mrs,
    discussions,
    project,
    get: async <T>(p: string) => (await request('GET', p)) as T,
    getAll: async <T>(p: string) => (await request('GET', p)) as T[],
    send: async <T>(method: 'POST' | 'PUT' | 'DELETE', p: string, body?: object) =>
      (await request(method, p, body as Record<string, unknown> | undefined)) as T | null,
  };
}

export async function makeBareRemote(): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-fixture-remote-'));
  await runCommandOk('git', ['init', '--quiet', '--bare', '--initial-branch=main', dir], { env: GIT_ENV });
  return `file://${dir}`;
}

export function remoteDir(url: string): string {
  return url.slice('file://'.length);
}

export async function remoteGit(url: string, args: readonly string[]): Promise<string> {
  return runCommandOk('git', ['-C', remoteDir(url), ...args], { env: GIT_ENV });
}

export function testProjectSnapshot() {
  return directorySnapshot(path.join(defaultRepoRoot(), 'test-project'));
}

export function seedDeps(api: FakeFixtureApi, remote: string, extra: Partial<SeedDeps> = {}): SeedDeps {
  let t = Date.parse('2026-12-14T09:30:00Z');
  return {
    api,
    remote,
    snapshot: testProjectSnapshot(),
    settings: () => Promise.resolve(DEFAULT_ENGINE_SETTINGS),
    now: () => new Date(t),
    sleep: (ms) => {
      t += ms;
      return Promise.resolve();
    },
    log: () => undefined,
    env: GIT_ENV,
    ...extra,
  };
}

export function headResolver(remote: string): (branch: string) => Promise<string> {
  return async (branch) => (await remoteGit(remote, ['rev-parse', `refs/heads/${branch}`])).trim();
}
