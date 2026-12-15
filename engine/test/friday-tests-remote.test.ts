import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_REMOTE, RemoteRefusedError, fixtureRemote } from '../scripts/friday-tests/config.js';
import { WorkClone } from '../scripts/friday-tests/git.js';
import { PreflightError, preflight } from '../scripts/friday-tests/project.js';
import { seed } from '../scripts/friday-tests/seed.js';
import { cleanup } from '../scripts/friday-tests/manage.js';
import type { SnapshotSource } from '../scripts/friday-tests/snapshot.js';
import { DEFAULT_ENGINE_SETTINGS } from '../src/settings/engine-settings.js';
import { GIT_ENV, fakeFixtureApi, makeBareRemote, seedDeps } from './support/fake-fixture-api.js';

const refused = [
  'git@gitlab.com:other/repo.git',
  'https://gitlab.com/other/repo.git',
  'git@gitlab.com:mike.andersen/friday-tests-old.git',
  'ssh://git@gitlab.com/mike.andersen/friday-tests.git',
  'file:/tmp/x',
  '/tmp/local-path',
  'git@gitlab.com:mike.andersen/friday-tests.git ',
  ' git@gitlab.com:mike.andersen/friday-tests.git',
  'git@gitlab.com:mike.andersen/friday-tests.git\n',
  'git@gitlab.com:mike.andersen/friday-tests.git/',
  'git@gitlab.com:Mike.Andersen/Friday-Tests.git',
  'GIT@GITLAB.COM:mike.andersen/friday-tests.git',
  'https://user:x@gitlab.com/mike.andersen/friday-tests.git',
  'FILE:///tmp/x.git',
];

const clean: SnapshotSource = { files: () => Promise.resolve(new Map()), assertClean: () => Promise.resolve() };
const settings = (): Promise<typeof DEFAULT_ENGINE_SETTINGS> => Promise.resolve(DEFAULT_ENGINE_SETTINGS);

function countingRun(): { run: typeof import('../src/exec.js').runCommandOk; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    run: (cmd: string, args: readonly string[]) => {
      calls.push(`${cmd} ${args.join(' ')}`);
      return Promise.resolve('');
    },
  };
}

describe('fixture git remote', () => {
  it('refuses any other remote in the environment override', () => {
    for (const remote of refused) {
      assert.throws(() => fixtureRemote({ FRIDAY_TESTS_REMOTE: remote }), RemoteRefusedError, remote);
    }
  });

  it('accepts the default and a file URL', () => {
    assert.equal(fixtureRemote({}), DEFAULT_REMOTE);
    assert.equal(fixtureRemote({ FRIDAY_TESTS_REMOTE: '' }), DEFAULT_REMOTE);
    assert.equal(fixtureRemote({ FRIDAY_TESTS_REMOTE: 'file:///tmp/x.git' }), 'file:///tmp/x.git');
  });

  it('refuses to clone another remote before running git', async () => {
    const r = countingRun();
    for (const remote of refused) await assert.rejects(WorkClone.open(remote, r.run, GIT_ENV), RemoteRefusedError);
    assert.deepEqual(r.calls, []);
  });

  it('refuses to seed or clean up against another remote before cloning', async () => {
    const r = countingRun();
    const remote = 'git@gitlab.com:mike.andersen/friday-tests-old.git';
    await assert.rejects(seed(['review-target'], seedDeps(fakeFixtureApi(), remote, { run: r.run })), PreflightError);
    await assert.rejects(
      cleanup({ api: fakeFixtureApi(), remote, log: () => undefined, run: r.run, env: GIT_ENV }),
      RemoteRefusedError,
    );
    assert.deepEqual(r.calls, []);
  });

  it('checks the remote against the project urls in preflight', async () => {
    const deps = (remote: string) => ({ api: fakeFixtureApi(), settings, snapshot: clean, remote });
    await preflight(deps(DEFAULT_REMOTE));
    await preflight(deps('file:///tmp/x.git'));
    const api = fakeFixtureApi({ project: { ssh_url_to_repo: 'git@gitlab.com:mike.andersen/renamed.git' } });
    await assert.rejects(preflight({ api, settings, snapshot: clean, remote: DEFAULT_REMOTE }), /not the fixture/);
    await assert.rejects(preflight(deps('https://gitlab.com/other/repo.git')), PreflightError);
  });

  it('still clones a file remote', async () => {
    const remote = await makeBareRemote();
    const clone = await WorkClone.open(remote, undefined, GIT_ENV);
    await clone.dispose();
  });
});
