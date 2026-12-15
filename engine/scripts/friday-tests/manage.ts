import { runCommandOk } from '../../src/exec.js';
import type { FixtureApi } from './api.js';
import { BRANCH_PREFIX, FIXTURE_LABEL, mrRef, projectPath } from './config.js';
import { WorkClone } from './git.js';

export interface FixtureMr {
  iid: number;
  title: string;
  source_branch: string;
  target_branch: string;
  web_url: string;
  labels: string[];
  detailed_merge_status: string;
  has_conflicts: boolean;
}

export class CleanupError extends Error {
  constructor(readonly failures: readonly string[]) {
    super(`Cleanup finished with ${failures.length} failure(s):\n- ${failures.join('\n- ')}`);
    this.name = 'CleanupError';
  }
}

export async function listFixtureMrs(api: FixtureApi): Promise<FixtureMr[]> {
  const mrs = await api.getAll<FixtureMr>(`${projectPath()}/merge_requests?state=opened&labels=${FIXTURE_LABEL}`);
  return mrs.filter((mr) => mr.labels.includes(FIXTURE_LABEL));
}

export function describeMr(mr: FixtureMr): string {
  return `${mrRef(mr.iid)}  ${mr.title}  ${mr.has_conflicts ? 'conflict' : mr.detailed_merge_status}  ${mr.web_url}`;
}

export async function deleteFixtureMr(api: FixtureApi, mr: FixtureMr): Promise<void> {
  if (!mr.labels.includes(FIXTURE_LABEL) || !mr.source_branch.startsWith(BRANCH_PREFIX)) {
    throw new Error(
      `Refusing to delete ${mrRef(mr.iid)}: it needs the ${FIXTURE_LABEL} label and a ${BRANCH_PREFIX} source branch`,
    );
  }
  await api.send('DELETE', `${projectPath()}/merge_requests/${mr.iid}`);
}

export async function cleanup(d: {
  api: FixtureApi;
  remote: string;
  log: (line: string) => void;
  run?: typeof runCommandOk;
  env?: NodeJS.ProcessEnv;
}): Promise<void> {
  const failures: string[] = [];
  const mrs = (await listFixtureMrs(d.api)).sort((a, b) => b.iid - a.iid);
  for (const mr of mrs) {
    try {
      await deleteFixtureMr(d.api, mr);
      d.log(`Deleted ${mrRef(mr.iid)}`);
    } catch (e) {
      failures.push(`${mrRef(mr.iid)}: ${(e as Error).message}`);
    }
  }

  const clone = await WorkClone.open(d.remote, d.run, d.env);
  try {
    for (const branch of await clone.remoteBranches()) {
      try {
        await clone.deleteRemoteBranch(branch);
        d.log(`Deleted branch ${branch}`);
      } catch (e) {
        failures.push(`${branch}: ${(e as Error).message}`);
      }
    }
  } finally {
    await clone.dispose();
  }
  if (failures.length > 0) throw new CleanupError(failures);
}
