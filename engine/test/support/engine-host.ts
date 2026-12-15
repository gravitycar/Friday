import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MemoryTokenStore } from '../../src/credentials/tokens.js';
import { startEngine } from '../../src/engine.js';
import { GitLabClient } from '../../src/gitlab/client.js';
import { HttpsGitLabTransport } from '../../src/gitlab/transport.js';
import { apiSocketPath, appSupportDir, engineSettingsPath } from '../../src/paths.js';
import { runGit } from '../../src/workspace/git.js';
import { CloneManager } from '../../src/workspace/clones.js';
import { FakeBartlebyRemote } from './fake-bartleby.js';

/**
 * Test host for the real built engine (dist/src/engine.js). It starts the same engine main.js starts and
 * handles signals the same way. The three seams main.js does not have are filled here: the GitLab token
 * store is in memory instead of the Keychain, the GitLab HTTP API is a local fake server, and the git
 * remote of each project is a local repository instead of gitlab.com. Bartleby is a fake remote.
 */
const realOrSelf = (p: string): string => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};
const hostRoot = process.env['FRIDAY_ROOT'];
if (
  hostRoot === undefined ||
  hostRoot === '' ||
  !['/tmp', '/var/folders', os.tmpdir()].some((base) =>
    realOrSelf(hostRoot).startsWith(`${realOrSelf(base)}${path.sep}`),
  )
) {
  throw new Error(
    'The engine test host needs FRIDAY_ROOT set to a folder inside a system temp directory (/tmp, /var/folders or the temp dir).',
  );
}
const seed = process.env['IT_SEED'] === '1';
const apiUrl = process.env['IT_GITLAB_URL'] ?? (seed ? 'http://127.0.0.1:9' : undefined);
const gitRoot =
  process.env['IT_GIT_REMOTES'] ?? (seed ? path.join(process.env['FRIDAY_ROOT'] ?? '', 'git') : undefined);
if (apiUrl === undefined || gitRoot === undefined) throw new Error('IT_GITLAB_URL and IT_GIT_REMOTES are required');

if (seed) {
  const root = process.env['FRIDAY_ROOT'] ?? '';
  const checkout = path.join(root, 'checkout');
  fs.cpSync(path.resolve(import.meta.dirname, '../../../../jobs'), path.join(checkout, 'jobs'), { recursive: true });
  for (const key of ['reviews', 'mr-comments', 'pipelines', 'rebases']) {
    const file = path.join(checkout, 'jobs', key, 'job.md');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/^enabled: .*$/m, 'enabled: false'));
  }
  const git = (args: readonly string[]): Promise<string> =>
    runGit(['-C', checkout, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args]);
  await git(['init', '--quiet', '--initial-branch=master']);
  await git(['add', '-A']);
  await git(['commit', '--quiet', '-m', 'jobs']);
  fs.mkdirSync(appSupportDir(), { recursive: true });
  fs.writeFileSync(
    engineSettingsPath(),
    `${JSON.stringify({ version: 1, run_limits: { mac: 2 }, checkout_path: checkout, repos: [{ project: 'metarouter/ion', default_branch: 'master', test_only: false }] }, null, 2)}\n`,
  );
}

type RemoteInfoFn = (project: string) => { url: string; scheme: 'file'; origin: string };
(CloneManager.prototype as unknown as { remoteInfo: RemoteInfoFn }).remoteInfo = (project) => {
  const url = `file://${path.join(gitRoot, project)}`;
  return { url, scheme: 'file', origin: 'file://' };
};

const tokens = new MemoryTokenStore({ gitlab: `glpat-${'t'.repeat(24)}` }); // gitleaks:allow
const gitlab = new GitLabClient({ transport: new HttpsGitLabTransport({ tokens, baseUrl: apiUrl }) });

const handle = await startEngine({
  tokens,
  gitlab,
  bartlebyRemote: new FakeBartlebyRemote(),
  ...(seed ? { claudeBin: null } : {}),
}).catch((err: unknown) => {
  process.stderr.write(`engine host failed to start: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});

if (seed) {
  const { store } = handle.context;
  const needsA = store.tasks.create({
    job: 'reviews',
    ref: 'metarouter/ion!101',
    subject: 'seeded question',
    created_by: 'job',
    notes: 'Which of the two approaches do you prefer?',
  });
  const run = store.runs.start({
    task: needsA.handle,
    host: 'mac',
    folder: (await handle.context.workspace.folders.prepareScratch(needsA.handle)).path,
    job_commit: 'abcdef0123',
    job_folder_dirty: false,
  });
  store.runs.setSession(run.id, 'sess-seeded-1');
  store.runs.end(run.id, { outcome: 'reported', cost_usd: 0.5 });
  store.tasks.escalate(needsA.handle, 'Which of the two approaches do you prefer?');
  store.tasks.create({
    job: 'reviews',
    ref: 'metarouter/ion!102',
    subject: 'seeded dismissal',
    created_by: 'job',
    status: 'needs feedback',
    notes: 'Not wanted.',
  });
  store.tasks.create({
    job: 'ad-hoc',
    ref: 'sc-4001',
    subject: 'seeded agent proposal',
    created_by: 'agent',
    prompt: 'Look into it.',
    description: 'An agent proposed this.',
  });
  const closed = store.tasks.create({
    job: 'pipelines',
    ref: 'metarouter/ion!103',
    subject: 'seeded finished work',
    created_by: 'job',
  });
  store.tasks.markInProgress(closed.handle);
  store.tasks.close(closed.handle, 'done-auto', { note: 'Retried the runner job.' });
}

process.stdout.write(`READY ${apiSocketPath()}\n`);

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.once(sig, () => void handle.stop(sig).finally(() => process.exit(0)));
}
process.on('uncaughtException', (err) => {
  handle.context.log.error('uncaught exception', { error: String(err) });
  void handle.stop('crash').finally(() => process.exit(1));
});
process.on('unhandledRejection', (err) => {
  handle.context.log.error('unhandled rejection', { error: String(err) });
  void handle.stop('crash').finally(() => process.exit(1));
});
