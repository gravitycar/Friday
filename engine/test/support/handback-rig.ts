import type { JobActionChecks } from '../../src/actions/types.js';
import { MemoryTokenStore } from '../../src/credentials/tokens.js';
import { createPushHandlers } from '../../src/handback/push-actions.js';
import { StagedBundles } from '../../src/handback/staged-bundles.js';
import { createLogger } from '../../src/log.js';
import { DEFAULT_ENGINE_SETTINGS } from '../../src/settings/engine-settings.js';
import { CloneManager } from '../../src/workspace/clones.js';
import { runGit } from '../../src/workspace/git.js';
import { makeWorkClone } from './bundles.js';
import { testGate } from './gate.js';
import { makeRemote, type Remote } from './git-fixtures.js';

export const PUSH_TOKEN = 'glpat-' + 'p'.repeat(20); // gitleaks:allow

type PushHandlers = ReturnType<typeof createPushHandlers>;

export interface HandbackRigOptions {
  checks?: JobActionChecks;
  mode?: 'live' | 'dry-run';
  mr?: Record<string, unknown>;
  wrapHandlers?: (
    h: PushHandlers,
    rig: { remote: Remote; rgit: (a: readonly string[]) => Promise<string> },
  ) => PushHandlers;
}

export async function makeHandbackRig(opts: HandbackRigOptions = {}) {
  const remote = await makeRemote();
  const rgit = (args: readonly string[]): Promise<string> =>
    runGit(['-C', remote.dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args]);
  await remote.commit({ 'README.md': 'base\n' });
  const head = await remote.commit({ 'feature.txt': 'one\n' }, { branch: 'feat' });
  await rgit(['checkout', '--quiet', 'master']);
  const lines: string[] = [];
  const log = createLogger({ name: 'test', sink: (l) => lines.push(l) });
  const clones = new CloneManager({
    settings: () => structuredClone(DEFAULT_ENGINE_SETTINGS),
    tokens: new MemoryTokenStore({ gitlab: PUSH_TOKEN }),
    remoteUrl: () => remote.url(''),
    logger: log,
  });
  const bundles = new StagedBundles();
  const handlers = createPushHandlers({
    clones,
    bundles,
    settings: () => structuredClone(DEFAULT_ENGINE_SETTINGS),
    log,
  });
  const mr = {
    id: 1,
    iid: 4657,
    project_id: 1,
    source_project_id: 1,
    title: 't',
    state: 'opened',
    sha: head,
    source_branch: 'feat',
    target_branch: 'master',
    author: { id: 1, username: 'u' },
    ...opts.mr,
  };
  const g = testGate({
    modes: { 'mr-comments': opts.mode ?? 'live', rebases: opts.mode ?? 'live' },
    routes: [['GET /merge_requests/4657$', () => mr]],
    ...(opts.checks === undefined ? {} : { checks: opts.checks }),
    handlers: opts.wrapHandlers ? opts.wrapHandlers(handlers, { remote, rgit }) : handlers,
  });
  const work = await makeWorkClone(remote, 'feat');
  return { remote, rgit, clones, bundles, handlers, work, head, lines, log, mr, ...g };
}

export type HandbackRig = Awaited<ReturnType<typeof makeHandbackRig>>;
