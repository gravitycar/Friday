import type { FixtureApi } from './api.js';
import { FIXTURE_PROJECT, assertFixtureRemote, projectPath } from './config.js';
import type { SnapshotSource } from './snapshot.js';
import { repoFor, type EngineSettingsFile } from '../../src/settings/engine-settings.js';

export interface Me {
  id: number;
  username: string;
}
export interface GitLabProject {
  id: number;
  path_with_namespace: string;
  visibility: string;
  default_branch: string | null;
  merge_method: string;
  ssh_url_to_repo?: string;
  http_url_to_repo?: string;
}
export interface GitLabMember {
  id: number;
  username: string;
  access_level: number;
}
export interface PreflightResult {
  me: Me;
  projectId: number;
  mergeMethod: string;
}

export class PreflightError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`Preflight failed:\n- ${problems.join('\n- ')}`);
    this.name = 'PreflightError';
  }
}

export const SEMI_LINEAR_MERGE_METHOD = 'rebase_merge';

export function projectProblems(p: GitLabProject, members: readonly GitLabMember[], me: Me): string[] {
  const problems: string[] = [];
  if (p.path_with_namespace !== FIXTURE_PROJECT) {
    problems.push(`Project is ${p.path_with_namespace}, expected ${FIXTURE_PROJECT}.`);
  }
  if (p.visibility !== 'private') problems.push(`Project visibility is ${p.visibility}, expected private.`);
  if (p.default_branch !== null && p.default_branch !== 'main') {
    problems.push(`Default branch is ${p.default_branch}, expected main.`);
  }
  const others = members.filter((m) => m.id !== me.id);
  if (!members.some((m) => m.id === me.id) || others.length > 0) {
    const names = members.map((m) => m.username).join(', ');
    problems.push(`Project members must be only ${me.username}; found: ${names || 'none'}.`);
  }
  return problems;
}

export function remoteProblems(remote: string, p: GitLabProject): string[] {
  if (remote.startsWith('file:///')) return [];
  if (remote === p.ssh_url_to_repo || remote === p.http_url_to_repo) return [];
  return [`Git remote ${remote} is not the fixture project's repository (${p.ssh_url_to_repo ?? 'unknown'}).`];
}

export function assertFixtureProject(p: GitLabProject, members: readonly GitLabMember[], me: Me): void {
  const problems = projectProblems(p, members, me);
  if (problems.length > 0) throw new PreflightError(problems);
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export async function preflight(d: {
  api: FixtureApi;
  settings: () => Promise<EngineSettingsFile>;
  snapshot: SnapshotSource;
  remote?: string;
}): Promise<PreflightResult> {
  const problems: string[] = [];
  let me: Me | undefined;
  let project: GitLabProject | undefined;

  try {
    me = await d.api.get<Me>('user');
  } catch (e) {
    problems.push(`glab is not logged in to gitlab.com or cannot reach it: ${message(e)}`);
  }

  try {
    project = await d.api.get<GitLabProject>(projectPath());
    if (me) {
      const members = await d.api.getAll<GitLabMember>(`${projectPath()}/members/all`);
      problems.push(...projectProblems(project, members, me));
    }
    if (d.remote !== undefined) {
      try {
        assertFixtureRemote(d.remote);
        problems.push(...remoteProblems(d.remote, project));
      } catch (e) {
        problems.push(message(e));
      }
    }
  } catch (e) {
    problems.push(`Cannot read the fixture project: ${message(e)}`);
  }

  try {
    const repo = repoFor(await d.settings(), FIXTURE_PROJECT);
    if (!repo.test_only || repo.default_branch !== 'main') {
      throw new Error('not test-only on main');
    }
  } catch (e) {
    problems.push(
      `Friday's engine settings must list ${FIXTURE_PROJECT} as test-only on main (settings.json, repos): ${message(e)}`,
    );
  }

  try {
    await d.snapshot.assertClean();
  } catch (e) {
    problems.push(message(e));
  }

  if (problems.length > 0 || !me || !project) throw new PreflightError(problems);
  return { me, projectId: project.id, mergeMethod: project.merge_method };
}

export async function setMergeMethod(api: FixtureApi): Promise<void> {
  await api.send('PUT', projectPath(), { merge_method: SEMI_LINEAR_MERGE_METHOD });
}
