import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FixtureApiError, glabApi } from '../scripts/friday-tests/api.js';
import type { SnapshotSource } from '../scripts/friday-tests/snapshot.js';
import { PreflightError, preflight } from '../scripts/friday-tests/project.js';
import { CommandFailedError, type ExecOptions } from '../src/exec.js';
import { DEFAULT_ENGINE_SETTINGS } from '../src/settings/engine-settings.js';
import { fakeFixtureApi } from './support/fake-fixture-api.js';

type Seen = { cmd: string; args: readonly string[]; opts: ExecOptions | undefined };

function recorder(reply: (n: number) => string): { run: typeof import('../src/exec.js').runCommandOk; seen: Seen[] } {
  const seen: Seen[] = [];
  return {
    seen,
    run: (cmd, args, opts) => {
      seen.push({ cmd, args, opts });
      return Promise.resolve(reply(seen.length));
    },
  };
}

const clean: SnapshotSource = { files: () => Promise.resolve(new Map()), assertClean: () => Promise.resolve() };
const settings = (): Promise<typeof DEFAULT_ENGINE_SETTINGS> => Promise.resolve(DEFAULT_ENGINE_SETTINGS);

describe('glab fixture api', () => {
  it('reads with glab api and no input', async () => {
    const r = recorder(() => '{"id":1}');
    await glabApi(r.run).get('projects/mike.andersen%2Ffriday-tests');
    assert.deepEqual(r.seen[0]?.args, ['api', '--hostname', 'gitlab.com', 'projects/mike.andersen%2Ffriday-tests']);
    assert.equal(r.seen[0]?.opts?.input, undefined);
  });

  it('sends a write body on stdin only', async () => {
    const r = recorder(() => '{"iid":3}');
    await glabApi(r.run).send('POST', 'projects/mike.andersen%2Ffriday-tests/merge_requests', { title: 'secret-ish' });
    const call = r.seen[0];
    assert.ok(call?.args.join(' ').includes('-X POST'));
    assert.ok(call?.args.join(' ').endsWith('--input -'));
    assert.ok(!call?.args.join(' ').includes('secret-ish'));
    assert.equal(call?.opts?.input, '{"title":"secret-ish"}');
  });

  it('keeps glab token variables out of the environment', async () => {
    const r = recorder(() => '{}');
    const saved = process.env['GITLAB_TOKEN'];
    process.env['GITLAB_TOKEN'] = 'x';
    try {
      await glabApi(r.run).get('user');
    } finally {
      if (saved === undefined) delete process.env['GITLAB_TOKEN'];
      else process.env['GITLAB_TOKEN'] = saved;
    }
    assert.equal(r.seen[0]?.opts?.env?.['GITLAB_TOKEN'], undefined);
  });

  it('pages until a short page', async () => {
    const pages = [100, 100, 3];
    const r = recorder((n) => JSON.stringify(Array.from({ length: pages[n - 1] ?? 0 }, (_, i) => i)));
    const all = await glabApi(r.run).getAll('projects/mike.andersen%2Ffriday-tests/members/all');
    assert.equal(all.length, 203);
    assert.equal(r.seen.length, 3);
    assert.ok(r.seen[2]?.args.at(-1)?.endsWith('per_page=100&page=3'));
  });

  it('reports bad JSON and failed commands with the method and path', async () => {
    await assert.rejects(glabApi(recorder(() => 'nope').run).get('user'), (e: Error) => {
      assert.ok(e instanceof FixtureApiError);
      assert.match(e.message, /GET user/);
      return true;
    });
    const failing: typeof import('../src/exec.js').runCommandOk = (cmd, args) =>
      Promise.reject(
        new CommandFailedError(cmd, args, {
          code: 1,
          signal: null,
          stdout: '',
          stderr: 'not logged in',
          timedOut: false,
          aborted: false,
          overflowed: false,
        }),
      );
    await assert.rejects(glabApi(failing).get('user'), /not logged in/);
  });

  it('refuses another project before running glab', async () => {
    const r = recorder(() => '{}');
    const other = ['metarouter', 'ion'].join('%2F');
    await assert.rejects(glabApi(r.run).get(`projects/${other}`), FixtureApiError);
    await assert.rejects(glabApi(r.run).get('projects/mike.andersen%2Ffriday-tests-other'), FixtureApiError);
    assert.equal(r.seen.length, 0);
  });
});

describe('fixture preflight', () => {
  const deps = (api = fakeFixtureApi(), snapshot = clean) => ({ api, settings, snapshot });

  it('passes for a private project with only Mike', async () => {
    const result = await preflight(deps());
    assert.equal(result.me.id, 7);
    assert.equal(result.mergeMethod, 'rebase_merge');
  });

  it('rejects the wrong project', async () => {
    const api = fakeFixtureApi({ project: { path_with_namespace: 'someone/else' } });
    await assert.rejects(preflight(deps(api)), PreflightError);
  });

  it('reports a public project and an extra member together', async () => {
    const api = fakeFixtureApi({
      project: { visibility: 'public' },
      members: [
        { id: 7, username: 'mike.andersen', access_level: 50 },
        { id: 8, username: 'other', access_level: 30 },
      ],
    });
    await assert.rejects(preflight(deps(api)), (e: PreflightError) => {
      assert.equal(e.problems.length, 2);
      return true;
    });
  });

  it('requires the test-only settings entry', async () => {
    const noEntry = (): Promise<typeof DEFAULT_ENGINE_SETTINGS> =>
      Promise.resolve({ ...DEFAULT_ENGINE_SETTINGS, repos: [] });
    await assert.rejects(preflight({ api: fakeFixtureApi(), settings: noEntry, snapshot: clean }), /settings\.json/);
  });

  it('reports a dirty snapshot', async () => {
    const dirty: SnapshotSource = {
      files: () => clean.files(),
      assertClean: () => Promise.reject(new Error('test-project/ has uncommitted changes')),
    };
    await assert.rejects(preflight(deps(fakeFixtureApi(), dirty)), /uncommitted/);
  });
});
