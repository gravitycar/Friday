import { MemoryTokenStore } from '../../src/credentials/tokens.js';
import { GitLabClient } from '../../src/gitlab/client.js';
import { RateGate } from '../../src/gitlab/rate-gate.js';
import { createLogger } from '../../src/log.js';
import { DEFAULT_ENGINE_SETTINGS, type EngineSettingsFile } from '../../src/settings/engine-settings.js';
import { CloneManager } from '../../src/workspace/clones.js';
import { runGit } from '../../src/workspace/git.js';
import { KeyedMutex } from '../../src/workspace/mutex.js';
import { WorkFolders } from '../../src/workspace/work-folders.js';
import { FakeGitLab } from './fake-gitlab.js';
import { makeRemote, type Remote } from './git-fixtures.js';
import { tempRoot } from './temp-root.js';

export const PROJECT = 'metarouter/ion';
export const TOKEN = 'glpat-' + 't'.repeat(20); // gitleaks:allow

export function handle(n: number): string {
  return `tk_${'a'.repeat(15)}${'abcdefghijklmnop'[n]}`;
}

export interface ApiMr {
  sha: string;
  target_branch: string;
}

export interface Rig {
  root: string;
  remote: Remote;
  fake: FakeGitLab;
  api: Map<number, ApiMr>;
  settings: EngineSettingsFile;
  clones: CloneManager;
  folders: WorkFolders;
  mutex: KeyedMutex;
  logs: string[];
  baseSha: string;
  addMr(iid: number, files: Record<string, string>, opts?: { symlinks?: Record<string, string> }): Promise<string>;
  git(args: readonly string[]): Promise<string>;
}

export interface RigOptions {
  mutex?: KeyedMutex;
  now?: () => Date;
  retentionDays?: number;
}

export async function makeRig(opts: RigOptions = {}): Promise<Rig> {
  const root = tempRoot();
  const remote = await makeRemote();
  const git = (args: readonly string[]): Promise<string> =>
    runGit(['-C', remote.dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
      config: { 'protocol.file.allow': 'always' },
    });
  const baseSha = await remote.commit({ 'README.md': 'base\n' });
  const api = new Map<number, ApiMr>();
  const fake = new FakeGitLab([
    [
      'GET /merge_requests/(\\d+)$',
      (req) => {
        const iid = Number(/merge_requests\/(\d+)$/.exec(req.path)?.[1]);
        const mr = api.get(iid) ?? { sha: baseSha, target_branch: 'master' };
        return { iid, sha: mr.sha, source_branch: `mr-${iid}`, target_branch: mr.target_branch, author: { id: 1 } };
      },
    ],
  ]);
  const gitlab = new GitLabClient({ transport: fake, gate: new RateGate({ sleep: () => Promise.resolve() }) });
  const settings = structuredClone(DEFAULT_ENGINE_SETTINGS);
  const logs: string[] = [];
  const logger = createLogger({ name: 'test', level: 'debug', sink: (line) => logs.push(line) });
  const mutex = opts.mutex ?? new KeyedMutex();
  const clones = new CloneManager({
    settings: () => settings,
    tokens: new MemoryTokenStore({ gitlab: TOKEN }),
    remoteUrl: () => remote.url(PROJECT),
    logger,
    mutex,
  });
  const folders = new WorkFolders({
    clones,
    gitlab,
    logger,
    mutex,
    now: opts.now,
    retentionDays: opts.retentionDays,
  });
  return {
    root,
    remote,
    fake,
    api,
    settings,
    clones,
    folders,
    mutex,
    logs,
    baseSha,
    git,
    async addMr(iid, files, o = {}) {
      const sha = await remote.commit(files, { branch: `mr-${iid}`, symlinks: o.symlinks });
      await remote.setMrHead(iid, sha);
      await git(['checkout', '--quiet', 'master']);
      await git(['branch', '-D', `mr-${iid}`]);
      api.set(iid, { sha, target_branch: 'master' });
      return sha;
    },
  };
}
