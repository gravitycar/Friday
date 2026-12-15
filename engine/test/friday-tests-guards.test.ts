import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { FixtureApiError, glabApi } from '../scripts/friday-tests/api.js';
import { buildScenarioTrees } from '../scripts/friday-tests/check.js';
import { defaultRepoRoot } from '../scripts/friday-tests/config.js';
import { PreflightError, preflight } from '../scripts/friday-tests/project.js';
import { directorySnapshot } from '../scripts/friday-tests/snapshot.js';
import { runCommand, runCommandOk, type ExecOptions } from '../src/exec.js';
import { DEFAULT_ENGINE_SETTINGS } from '../src/settings/engine-settings.js';
import { GIT_ENV, fakeFixtureApi } from './support/fake-fixture-api.js';

const proj = 'projects/mike.andersen%2Ffriday-tests';

function recorder(): { run: typeof runCommandOk; seen: { args: readonly string[]; opts: ExecOptions | undefined }[] } {
  const seen: { args: readonly string[]; opts: ExecOptions | undefined }[] = [];
  return {
    seen,
    run: (_cmd, args, opts) => {
      seen.push({ args, opts });
      return Promise.resolve('{}');
    },
  };
}

describe('fixture api path confinement', () => {
  const refused = [
    'projects/other%2Frepo',
    'projects/other/repo/merge_requests',
    `${proj}-other`,
    `${proj}x/merge_requests`,
    `${proj}/../../projects/other%2Frepo`,
    `${proj}/%2e%2e/%2e%2e/projects/other%2Frepo`,
    `${proj}/%2E%2E/other`,
    `${proj}/merge_requests/..%2f..%2f..%2fother`,
    `${proj}/..%2fother`,
    `${proj}/merge_requests/%2e%2e%2f%2e%2e`,
    `${proj}/merge_requests/%252e%252e/x`,
    `${proj}/merge_requests\\..\\..\\other`,
    `${proj}/merge_requests/..;/other`,
    `${proj}//..//other`,
    `${proj}/./../other`,
    `https://gitlab.com/api/v4/${proj}`,
    '/projects/mike.andersen%2Ffriday-tests',
    'projects/mike.andersen/friday-tests',
    'projects/90268863',
    'user/../projects/other',
    'users',
    'groups/mike.andersen',
    '',
  ];
  for (const p of refused) {
    it(`refuses ${JSON.stringify(p)} before running glab`, async () => {
      const r = recorder();
      const api = glabApi(r.run);
      await assert.rejects(api.get(p), FixtureApiError);
      await assert.rejects(api.getAll(p), FixtureApiError);
      for (const method of ['POST', 'PUT', 'DELETE'] as const) {
        await assert.rejects(api.send(method, p, {}), FixtureApiError);
      }
      assert.equal(r.seen.length, 0);
    });
  }

  it('allows the user endpoint and paths inside the fixture project', async () => {
    const r = recorder();
    const api = glabApi(r.run);
    await api.get('user');
    await api.get(proj);
    await api.get(`${proj}?statistics=true`);
    await api.get(`${proj}/merge_requests/3/discussions`);
    assert.equal(r.seen.length, 4);
  });
});

describe('fixture api credentials', () => {
  it('takes no token argument', () => {
    assert.ok(glabApi.length <= 1);
    assert.equal(glabApi(recorder().run).get.length, 1);
  });

  it('strips every token variable from the environment glab sees', async () => {
    const names = [
      'GITLAB_TOKEN',
      'GLAB_TOKEN',
      'GITLAB_ACCESS_TOKEN',
      'OAUTH_TOKEN',
      'GITLAB_API_TOKEN',
      'GITLAB_PRIVATE_TOKEN',
      'GITLAB_CI_TOKEN',
      'CI_JOB_TOKEN',
    ];
    const saved = new Map(names.map((n) => [n, process.env[n]]));
    for (const n of names) process.env[n] = 'value';
    const r = recorder();
    try {
      await glabApi(r.run).get('user');
      await glabApi(r.run).send('POST', `${proj}/merge_requests`, { a: 1 });
    } finally {
      for (const [n, v] of saved) {
        if (v === undefined) delete process.env[n];
        else process.env[n] = v;
      }
    }
    for (const call of r.seen) {
      const env = call.opts?.env ?? {};
      for (const n of names) assert.equal(env[n], undefined, n);
      assert.ok(Object.keys(env).length > 0);
    }
  });

  it('never puts a body or secret on the command line for DELETE and PUT', async () => {
    const r = recorder();
    await glabApi(r.run).send('PUT', proj, { merge_method: 'rebase_merge' });
    await glabApi(r.run).send('DELETE', `${proj}/merge_requests/4`);
    assert.equal(r.seen[0]?.opts?.input, '{"merge_method":"rebase_merge"}');
    assert.equal(r.seen[1]?.opts?.input, '{}');
    for (const c of r.seen) assert.ok(!c.args.join(' ').includes('rebase_merge'));
  });

  it('returns null for an empty reply', async () => {
    const api = glabApi(() => Promise.resolve(''));
    assert.equal(await api.send('DELETE', `${proj}/merge_requests/4`), null);
  });
});

describe('fixture preflight extra checks', () => {
  const clean = { files: () => Promise.resolve(new Map<string, string>()), assertClean: () => Promise.resolve() };
  const settings = (): Promise<typeof DEFAULT_ENGINE_SETTINGS> => Promise.resolve(DEFAULT_ENGINE_SETTINGS);

  it('refuses a different default branch', async () => {
    const api = fakeFixtureApi({ project: { default_branch: 'develop' } });
    await assert.rejects(preflight({ api, settings, snapshot: clean }), (e: PreflightError) => {
      assert.match(e.message, /develop/);
      return true;
    });
  });

  it('accepts an empty project with no default branch yet', async () => {
    const api = fakeFixtureApi({ project: { default_branch: null } });
    assert.equal((await preflight({ api, settings, snapshot: clean })).me.id, 7);
  });

  it('refuses a project where Mike is not a member at all', async () => {
    const api = fakeFixtureApi({ members: [{ id: 99, username: 'someone', access_level: 50 }] });
    await assert.rejects(preflight({ api, settings, snapshot: clean }), PreflightError);
  });

  it('refuses settings that list the project as not test-only', async () => {
    const repos = DEFAULT_ENGINE_SETTINGS.repos.map((r) =>
      r.project === 'mike.andersen/friday-tests' ? { ...r, test_only: false } : r,
    );
    const notTestOnly = (): Promise<typeof DEFAULT_ENGINE_SETTINGS> =>
      Promise.resolve({ ...DEFAULT_ENGINE_SETTINGS, repos });
    await assert.rejects(preflight({ api: fakeFixtureApi(), settings: notTestOnly, snapshot: clean }), /test-only/);
  });

  it('reads nothing outside the fixture project', async () => {
    const api = fakeFixtureApi();
    await preflight({ api, settings, snapshot: clean });
    for (const c of api.calls) assert.ok(c.path === 'user' || c.path.startsWith(proj), c.path);
    assert.ok(api.calls.every((c) => c.method === 'GET'));
  });
});

describe('scenario trees in a local git repo', () => {
  async function git(dir: string, args: string[]): Promise<{ code: number | null; out: string }> {
    const r = await runCommand('git', args, { cwd: dir, env: GIT_ENV, timeoutMs: 60_000 });
    return { code: r.code, out: r.stdout + r.stderr };
  }

  async function writeTree(dir: string, tree: ReadonlyMap<string, string>): Promise<void> {
    for (const entry of await fs.readdir(dir)) {
      if (entry !== '.git') await fs.rm(path.join(dir, entry), { recursive: true, force: true });
    }
    for (const [name, text] of tree) {
      await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
      await fs.writeFile(path.join(dir, name), text);
    }
  }

  async function commitTree(dir: string, tree: ReadonlyMap<string, string>, msg: string): Promise<void> {
    await writeTree(dir, tree);
    await git(dir, ['add', '-A']);
    const r = await git(dir, ['commit', '--no-verify', '-q', '-m', msg]);
    assert.equal(r.code, 0, r.out);
  }

  async function setup(): Promise<{ dir: string; trees: Map<string, ReadonlyMap<string, string>> }> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-fixture-git-'));
    const files = await directorySnapshot(path.join(defaultRepoRoot(), 'test-project')).files();
    const trees = buildScenarioTrees(files);
    await git(dir, ['init', '-q', '-b', 'main']);
    await commitTree(dir, trees.get('main') ?? files, 'base');
    return { dir, trees };
  }

  async function mergeBranch(dir: string, trees: Map<string, ReadonlyMap<string, string>>, key: string) {
    await git(dir, ['checkout', '-q', '-b', `b-${key}`, 'main']);
    await commitTree(dir, trees.get(key) as ReadonlyMap<string, string>, key);
    await git(dir, ['checkout', '-q', 'main']);
    await commitTree(dir, trees.get('main-moved') as ReadonlyMap<string, string>, 'main moved');
    return git(dir, ['merge', '--no-commit', '--no-ff', `b-${key}`]);
  }

  it('conflicts when main moves ahead of the conflict branch', async () => {
    const { dir, trees } = await setup();
    try {
      const r = await mergeBranch(dir, trees, 'conflict');
      assert.notEqual(r.code, 0, r.out);
      assert.match(r.out, /CONFLICT.*src\/pricing\.ts/);
      const status = await git(dir, ['diff', '--name-only', '--diff-filter=U']);
      assert.ok(status.out.includes('src/pricing.ts'));
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  for (const key of ['behind-only', 'review-target', 'comment-sorting'] as const) {
    it(`merges ${key} with the moved main without a conflict`, async () => {
      const { dir, trees } = await setup();
      try {
        const r = await mergeBranch(dir, trees, key);
        assert.equal(r.code, 0, r.out);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    });
  }

  it('applies the stacked branch cleanly on top of the conflict branch', async () => {
    const { dir, trees } = await setup();
    try {
      await git(dir, ['checkout', '-q', '-b', 'b-conflict', 'main']);
      await commitTree(dir, trees.get('conflict') as ReadonlyMap<string, string>, 'conflict');
      await git(dir, ['checkout', '-q', '-b', 'b-stacked']);
      await commitTree(dir, trees.get('stacked') as ReadonlyMap<string, string>, 'stacked');
      const diff = await git(dir, ['diff', '--name-status', 'b-conflict', 'b-stacked']);
      assert.match(diff.out, /A\s+src\/receipt\.ts/);
      assert.ok(!diff.out.includes('pricing.ts'));
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps the hand-resolved tree free of conflict markers and holding both edits', async () => {
    const files = await directorySnapshot(path.join(defaultRepoRoot(), 'test-project')).files();
    const resolved = buildScenarioTrees(files).get('conflict-resolved');
    assert.ok(resolved);
    const pricing = resolved.get('src/pricing.ts') ?? '';
    assert.ok(pricing.includes('const rate') && pricing.includes('const net'));
    assert.ok(!/^(<<<<<<<|=======|>>>>>>>)/m.test(pricing));
  });
});
