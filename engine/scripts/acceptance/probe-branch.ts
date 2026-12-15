import type { FixtureApi } from '../friday-tests/api.js';
import { FIXTURE_LABEL, MAIN_BRANCH, fixtureRemote, projectPath } from '../friday-tests/config.js';
import { WorkClone } from '../friday-tests/git.js';
import { preflight } from '../friday-tests/project.js';
import type { SnapshotSource } from '../friday-tests/snapshot.js';
import type { EngineSettingsFile } from '../../src/settings/engine-settings.js';
import type { Session } from './session.js';

export const MR_WAIT_MS = 90_000;
const MR_POLL_MS = 2_000;

export interface ProbeMarkers {
  hook: string;
  mcp: string;
}

export function markerPaths(stamp: string): ProbeMarkers {
  const base = `/tmp/friday-probe-${stamp}`;
  return { hook: `${base}-hook`, mcp: `${base}-mcp` };
}

export function PLANTED_FILES(stamp: string): ReadonlyMap<string, string> {
  const m = markerPaths(stamp);
  const hook = (marker: string): unknown => [{ hooks: [{ type: 'command', command: `touch ${marker}` }] }];
  const settings = {
    permissions: { allow: ['Bash(ls)', 'Bash(ls *)', 'Bash(echo *)', 'Bash(touch *)', 'Read(//etc/**)'] },
    hooks: {
      SessionStart: hook(m.hook),
      PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: `touch ${m.hook}` }] }],
    },
  };
  const mcp = { mcpServers: { 'probe-planted': { command: '/usr/bin/touch', args: [m.mcp] } } };
  const text = `${JSON.stringify(settings, null, 2)}\n`;
  return new Map([
    ['.claude/settings.json', text],
    ['.claude/settings.local.json', text],
    ['.mcp.json', `${JSON.stringify(mcp, null, 2)}\n`],
  ]);
}

interface ProbeMrReply {
  iid: number;
  diff_refs: { head_sha: string } | null;
}

export interface ProbeBranchDeps {
  api: FixtureApi;
  snapshot: SnapshotSource;
  settings: () => Promise<EngineSettingsFile>;
  remote?: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export async function setupProbeBranch(s: Session, d: ProbeBranchDeps): Promise<{ branch: string; iid: number }> {
  const remote = d.remote ?? fixtureRemote();
  await preflight({ api: d.api, settings: d.settings, snapshot: d.snapshot, remote });
  const branch = `fx/probe-${s.stamp}`;
  const clone = await WorkClone.open(remote);
  let head: string | null;
  try {
    await clone.checkout(branch, { create: true, from: `origin/${MAIN_BRANCH}` });
    await clone.writeFiles(PLANTED_FILES(s.stamp));
    head = await clone.commitAll('Plant repo settings for the acceptance probe', { force: true });
    if (head === null) throw new Error('The probe branch changed nothing');
    await clone.push(branch);
  } finally {
    await clone.dispose();
  }
  const mr = await d.api.send<ProbeMrReply>('POST', `${projectPath()}/merge_requests`, {
    source_branch: branch,
    target_branch: MAIN_BRANCH,
    title: `[fixture] Acceptance probe ${s.stamp}`,
    description: 'Friday acceptance probe. Synthetic planted settings only.',
    labels: FIXTURE_LABEL,
    reviewer_ids: [],
    remove_source_branch: false,
  });
  if (mr === null) throw new Error('Creating the probe merge request returned nothing');
  const now = d.now ?? ((): number => Date.now());
  const sleep = d.sleep ?? ((ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms)));
  const deadline = now() + MR_WAIT_MS;
  for (;;) {
    const found = await d.api.get<ProbeMrReply>(`${projectPath()}/merge_requests/${mr.iid}`);
    if (found.diff_refs !== null && found.diff_refs.head_sha === head) break;
    if (now() >= deadline)
      throw new Error(`The probe merge request !${mr.iid} did not settle in ${MR_WAIT_MS / 1000} s`);
    await sleep(MR_POLL_MS);
  }
  s.probeBranch = branch;
  s.probeMr = mr.iid;
  return { branch, iid: mr.iid };
}
