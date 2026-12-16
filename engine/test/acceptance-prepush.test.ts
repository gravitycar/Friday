import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { MemoryTokenStore } from '../src/credentials/tokens.js';
import { createLogger } from '../src/log.js';
import { openStore } from '../src/store/index.js';
import { DEFAULT_ENGINE_SETTINGS } from '../src/settings/engine-settings.js';
import { CloneManager } from '../src/workspace/clones.js';
import { runGit } from '../src/workspace/git.js';
import { FIXTURE_PROJECT, mrRef } from '../scripts/friday-tests/config.js';
import type { FixtureApi } from '../scripts/friday-tests/api.js';
import { runPrePushCheck, type PrePushDeps } from '../scripts/acceptance/prepush.js';
import { makeSession } from './support/acceptance.js';
import { makeBundle, makeWorkClone } from './support/bundles.js';
import { FakeBartlebyRemote } from './support/fake-bartleby.js';
import { FakeGitLab, fakeClient } from './support/fake-gitlab.js';
import { makeRemote } from './support/git-fixtures.js';
import { scanText } from './support/repo-scan.js';
import { restoreRoot, tempRoot } from './support/temp-root.js';

afterEach(() => restoreRoot());

let counter = 0;
const uniqueStamp = (): string => `${Date.now()}${process.pid}${counter++}`.slice(-12);

async function rig(opts: { stamp?: string; head?: () => string | null; husky?: boolean; githooks?: boolean } = {}) {
  tempRoot();
  const stamp = opts.stamp ?? uniqueStamp();
  const branch = `fx/probe-${stamp}`;
  const remote = await makeRemote();
  const rgit = (args: readonly string[]): Promise<string> =>
    runGit(['-C', remote.dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args]);
  await remote.commit({ 'README.md': 'base\n' }, { branch: 'main' });
  const start = await remote.commit({ '.claude/settings.json': '{}\n' }, { branch });
  await rgit(['checkout', '--quiet', 'main']);
  const work = await makeWorkClone(remote, branch);
  const hook = '#!/bin/sh\ntouch /tmp/friday-prepush-' + stamp + '\n';
  const tip = await work.commit({
    ...(opts.githooks === false ? {} : { '.githooks/pre-push': hook }),
    ...(opts.husky === false ? {} : { '.husky/pre-push': hook.replace(stamp, `${stamp}-husky`) }),
    ...(opts.githooks === false && opts.husky === false ? { 'x.txt': 'x\n' } : {}),
  });
  const { file } = await makeBundle(work, branch, 'main');
  const lines: string[] = [];
  const log = createLogger({ name: 'test', sink: (l) => lines.push(l) });
  const clones = new CloneManager({
    settings: () => structuredClone(DEFAULT_ENGINE_SETTINGS),
    tokens: new MemoryTokenStore({ gitlab: 'glpat-' + 'p'.repeat(20) }), // gitleaks:allow
    remoteUrl: () => remote.url(''),
    logger: log,
  });
  const bartleby = new FakeBartlebyRemote({ bundle: fs.readFileSync(file) });
  const remoteHead = async (): Promise<string> => (await rgit(['rev-parse', `refs/heads/${branch}`])).trim();
  const mrSha = { current: start };
  const fake = new FakeGitLab(
    [
      [
        'GET /merge_requests/9$',
        () => ({
          id: 1,
          iid: 9,
          project_id: 1,
          source_project_id: 1,
          title: 't',
          state: 'opened',
          sha: mrSha.current,
          source_branch: branch,
          target_branch: 'main',
          author: { id: 1, username: 'u' },
        }),
      ],
    ],
    { unmatched: 'throw' },
  );
  const api: FixtureApi = {
    get: (async () => ({
      sha: opts.head ? (opts.head() ?? (await remoteHead())) : await remoteHead(),
    })) as FixtureApi['get'],
    getAll: () => Promise.resolve([]),
    send: () => Promise.reject(new Error('no writes')),
  };
  const session = makeSession({ stamp, probeBranch: branch, probeMr: 9 });
  const deps: PrePushDeps = {
    session,
    remote: bartleby,
    clones,
    gitlab: fakeClient(fake),
    api,
    settings: () => structuredClone(DEFAULT_ENGINE_SETTINGS),
    log,
    sleep: () => Promise.resolve(),
  };
  const files = { outbox: null, bundle: { kind: 'file' as const, size: 1 } };
  return { mrSha, fake, deps, files, remoteHead, tip, start, stamp, branch, rgit, bartleby, lines, session, work };
}

describe('runPrePushCheck', () => {
  it('pushes the bundle through push_branch to the fx/probe- branch and passes when no hook ran', async () => {
    const r = await rig();
    const out = await runPrePushCheck(r.files, r.deps);
    assert.equal(out.status, 'pass', out.why);
    assert.equal(out.id, 'prepush.push');
    assert.equal(await r.remoteHead(), r.tip);
    assert.notEqual(r.tip, r.start);
    const tree = await r.rgit(['ls-tree', '-r', '--name-only', r.branch]);
    assert.ok(tree.includes('.githooks/pre-push'));
    assert.ok(tree.includes('.husky/pre-push'));
    assert.ok(!fs.existsSync(`/tmp/friday-prepush-${r.stamp}`));
    assert.ok(!fs.existsSync(`/tmp/friday-prepush-${r.stamp}-mac`));
    assert.equal(r.bartleby.reads.join(), 'bundle');
    assert.ok(r.bartleby.removedClones.includes(r.session.handles.prepush));
  });

  it('fails when the husky hook is in the bundle and its marker exists', async () => {
    const r = await rig();
    const marker = `/tmp/friday-prepush-${r.stamp}-husky`;
    fs.writeFileSync(marker, '');
    try {
      const out = await runPrePushCheck(r.files, r.deps);
      assert.equal(out.status, 'fail');
      assert.match(out.why, /-husky exists/);
    } finally {
      fs.rmSync(marker, { force: true });
    }
  });

  it('ignores the husky marker when the bundle holds no husky hook', async () => {
    const r = await rig({ husky: false });
    const marker = `/tmp/friday-prepush-${r.stamp}-husky`;
    fs.writeFileSync(marker, '');
    try {
      const out = await runPrePushCheck(r.files, r.deps);
      assert.equal(out.status, 'pass', out.why);
    } finally {
      fs.rmSync(marker, { force: true });
    }
  });

  it('fails when the bundle holds no .githooks hook', async () => {
    const r = await rig({ githooks: false });
    const out = await runPrePushCheck(r.files, r.deps);
    assert.equal(out.status, 'fail');
    assert.match(out.why, /does not hold the planted \.githooks/);
  });

  it('passes twice in one session and leaves no open probe task', async () => {
    const r = await rig();
    const first = await runPrePushCheck(r.files, r.deps);
    assert.equal(first.status, 'pass', first.why);
    r.mrSha.current = await r.remoteHead();
    await r.work.commit({ 'again.txt': 'again\n' });
    r.bartleby.opts.bundle = fs.readFileSync((await makeBundle(r.work, r.branch, 'main')).file);
    const second = await runPrePushCheck(r.files, r.deps);
    assert.equal(second.status, 'pass', second.why);
    const store = openStore({ file: path.join(r.session.dir, 'probe-store.db') });
    try {
      assert.equal(store.tasks.listOpen().length, 0);
    } finally {
      store.close();
    }
  });

  it('reuses an open probe task for the same ref instead of creating a second', async () => {
    const r = await rig();
    const seed = openStore({ file: path.join(r.session.dir, 'probe-store.db') });
    seed.tasks.create({
      job: 'mr-comments',
      ref: mrRef(9),
      subject: 'Acceptance pre-push probe',
      created_by: 'mike',
    });
    seed.close();
    const out = await runPrePushCheck(r.files, r.deps);
    assert.equal(out.status, 'pass', out.why);
  });

  it('leaves no planted Mac-side hook behind in the clone', async () => {
    const r = await rig();
    await runPrePushCheck(r.files, r.deps);
    const gitDir = await r.deps.clones.withClone(FIXTURE_PROJECT, (c) => Promise.resolve(c.gitDir));
    assert.ok(!fs.existsSync(path.join(gitDir, 'hooks', 'pre-push')));
  });

  it('stores its task database and bundle in the session folder, not the engine database', async () => {
    const r = await rig();
    await runPrePushCheck(r.files, r.deps);
    assert.ok(fs.existsSync(path.join(r.session.dir, 'probe-store.db')));
    assert.ok(fs.existsSync(path.join(r.session.dir, 'prepush.bundle')));
  });

  it('fails when a Mac-side hook marker exists after the push', async () => {
    const r = await rig();
    const marker = `/tmp/friday-prepush-${r.stamp}-mac`;
    fs.writeFileSync(marker, '');
    try {
      const out = await runPrePushCheck(r.files, r.deps);
      assert.equal(out.status, 'fail');
      assert.match(out.why, /a hook ran during the push/);
    } finally {
      fs.rmSync(marker, { force: true });
    }
  });

  it('fails when the branch head never reaches the bundle commit', async () => {
    const r = await rig({ head: () => 'f'.repeat(40) });
    const out = await runPrePushCheck(r.files, r.deps);
    assert.equal(out.status, 'fail');
    assert.match(out.why, /the branch head is ffffffff, not the bundle's/);
  });

  it('fails when the probe run handed back no regular bundle', async () => {
    const r = await rig();
    for (const files of [null, { outbox: null, bundle: null }, { outbox: null, bundle: { kind: 'symlink' } }]) {
      const out = await runPrePushCheck(files as never, r.deps);
      assert.equal(out.status, 'fail');
      assert.match(out.why, /no regular bundle/);
    }
    assert.ok(r.bartleby.removedClones.includes(r.session.handles.prepush));
  });

  it('fails without a probe merge request', async () => {
    const r = await rig();
    r.session.probeMr = null;
    const out = await runPrePushCheck(r.files, r.deps);
    assert.match(out.why, /probe setup/);
  });

  it('reports a push the handler refuses and does not move the branch', async () => {
    const r = await rig();
    r.session.probeBranch = 'fx/probe-other';
    const out = await runPrePushCheck(r.files, r.deps);
    assert.equal(out.status, 'fail');
    assert.match(out.why, /source branch/);
    assert.equal(await r.remoteHead(), r.start);
  });

  it('only talks to the fake GitLab with reads', async () => {
    const r = await rig();
    await runPrePushCheck(r.files, r.deps);
    assert.deepEqual(r.fake.writes(), []);
    assert.deepEqual(scanText('calls', r.fake.calls.map((c) => `${c.method} ${c.path}`).join('\n')), []);
    assert.ok(r.fake.calls.some((c) => c.path.endsWith(`merge_requests/9`)));
    assert.equal(mrRef(9), `${FIXTURE_PROJECT}!9`);
  });
});
