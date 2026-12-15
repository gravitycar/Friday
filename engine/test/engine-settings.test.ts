import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { checkResult } from '../src/api/validate.js';
import { EngineSettingsError, UnknownRepoError } from '../src/jobs/errors.js';
import { engineSettingsPath } from '../src/paths.js';
import {
  checkCheckoutPath,
  DEFAULT_ENGINE_SETTINGS,
  loadEngineSettings,
  parseEngineSettings,
  repoFor,
  resolvedCheckout,
  toEngineSettingsView,
  updateEngineSetting,
} from '../src/settings/engine-settings.js';
import { makeCheckout } from './support/job-fixtures.js';
import { restoreRoot, tempRoot } from './support/temp-root.js';

function withChange(change: (o: Record<string, unknown>) => void): string {
  const o = structuredClone(DEFAULT_ENGINE_SETTINGS) as unknown as Record<string, unknown>;
  change(o);
  return JSON.stringify(o);
}

function fieldOf(text: string): string {
  try {
    parseEngineSettings(text);
  } catch (err) {
    assert.ok(err instanceof EngineSettingsError);
    return err.field;
  }
  return assert.fail('expected an EngineSettingsError');
}

describe('engine settings', () => {
  beforeEach(() => {
    tempRoot();
  });
  afterEach(() => restoreRoot());

  it('returns the defaults when the file is missing', async () => {
    const s = await loadEngineSettings();
    assert.deepEqual(s, DEFAULT_ENGINE_SETTINGS);
    assert.deepEqual(s.run_limits, { mac: 2 });
    assert.deepEqual(
      s.repos.find((r) => r.project === 'mike.andersen/friday-tests'),
      {
        project: 'mike.andersen/friday-tests',
        default_branch: 'main',
        test_only: true,
      },
    );
    assert.deepEqual(
      s.repos.filter((r) => !r.test_only).map((r) => r.default_branch),
      ['master', 'master'],
    );
  });

  it('returns a copy of the defaults', async () => {
    const s = await loadEngineSettings();
    s.run_limits.mac = 9;
    assert.equal(DEFAULT_ENGINE_SETTINGS.run_limits.mac, 2);
  });

  it('gives the contract shape with the checkout expanded', async () => {
    const s = await loadEngineSettings();
    const view = toEngineSettingsView(s);
    assert.equal(view.checkout_path, path.join(os.homedir(), 'projects/Friday'));
    assert.equal(resolvedCheckout(s), view.checkout_path);
    assert.deepEqual(checkResult('settings.get', view), view);
    assert.deepEqual(Object.keys(view.run_limits), ['mac']);
  });

  it('writes a run limit update with mode 0600 and leaves other keys alone', async () => {
    const r = await updateEngineSetting({ field: 'run_limit_mac', value: 4 });
    assert.equal(r.run_limits.mac, 4);
    const file = engineSettingsPath();
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
    const onDisk = parseEngineSettings(await fs.readFile(file, 'utf8'));
    assert.deepEqual(onDisk, { ...DEFAULT_ENGINE_SETTINGS, run_limits: { mac: 4 } });
    assert.ok((await fs.readFile(file, 'utf8')).endsWith('}\n'));
  });

  it('keeps hand edits to repos across an update', async () => {
    const text = withChange((o) => {
      (o['repos'] as unknown[]).push({ project: 'group/extra', default_branch: 'trunk', test_only: false });
    });
    await fs.mkdir(path.dirname(engineSettingsPath()), { recursive: true });
    await fs.writeFile(engineSettingsPath(), text);
    const r = await updateEngineSetting({ field: 'run_limit_mac', value: 3 });
    assert.equal(r.repos.length, 4);
    assert.equal(repoFor(await loadEngineSettings(), 'group/extra').default_branch, 'trunk');
  });

  for (const value of [0, 17, 2.5, -1, '3', null]) {
    it(`refuses the run limit ${JSON.stringify(value)}`, async () => {
      await assert.rejects(
        updateEngineSetting({ field: 'run_limit_mac', value } as never),
        (e) => e instanceof EngineSettingsError && e.field === '/run_limits/mac',
      );
      await assert.rejects(fs.stat(engineSettingsPath()));
    });
  }

  for (const value of [1, 16]) {
    it(`accepts the run limit ${value}`, async () => {
      assert.equal((await updateEngineSetting({ field: 'run_limit_mac', value })).run_limits.mac, value);
    });
  }

  it('refuses a Bartleby run limit everywhere', async () => {
    assert.equal(
      fieldOf(withChange((o) => ((o['run_limits'] as object) = { mac: 2, bartleby: 1 }))),
      '/run_limits/bartleby',
    );
    assert.equal('bartleby' in DEFAULT_ENGINE_SETTINGS.run_limits, false);
    assert.equal('bartleby' in toEngineSettingsView(DEFAULT_ENGINE_SETTINGS).run_limits, false);
    await assert.rejects(updateEngineSetting({ field: 'run_limit_bartleby', value: 1 } as never));
  });

  it('accepts a checkout path that holds a jobs folder and stores it as written', async () => {
    const root = await makeCheckout({ 'jobs/.keep': '' });
    const r = await updateEngineSetting({ field: 'checkout_path', value: root });
    assert.equal(r.checkout_path, root);
    assert.equal((await loadEngineSettings()).checkout_path, root);
  });

  it('refuses a checkout without a jobs folder and leaves the file unchanged', async () => {
    await updateEngineSetting({ field: 'run_limit_mac', value: 3 });
    const before = await fs.readFile(engineSettingsPath(), 'utf8');
    const root = await makeCheckout({ 'README.md': 'x' });
    await assert.rejects(
      updateEngineSetting({ field: 'checkout_path', value: root }),
      (e) => e instanceof EngineSettingsError && e.field === '/checkout_path',
    );
    assert.equal(await fs.readFile(engineSettingsPath(), 'utf8'), before);
  });

  it('explains why a checkout path is refused', async () => {
    const root = await makeCheckout({ 'file.txt': 'x', 'jobs/.keep': '' });
    assert.match((await checkCheckoutPath('relative/path')) ?? '', /absolute/);
    assert.match((await checkCheckoutPath(path.join(root, 'missing'))) ?? '', /does not exist/);
    assert.match((await checkCheckoutPath(path.join(root, 'file.txt'))) ?? '', /not a folder/);
    assert.match((await checkCheckoutPath(os.tmpdir())) ?? '', /no jobs folder/);
    assert.equal(await checkCheckoutPath(root), null);
  });

  it('expands a leading tilde when checking the checkout path', async () => {
    const reason = await checkCheckoutPath('~/definitely-not-here-friday');
    assert.match(reason ?? '', /does not exist/);
  });
});

describe('parseEngineSettings', () => {
  it('round-trips the defaults', () => {
    assert.deepEqual(parseEngineSettings(JSON.stringify(DEFAULT_ENGINE_SETTINGS)), DEFAULT_ENGINE_SETTINGS);
  });

  const cases: [string, string, string][] = [
    ['unknown root key', withChange((o) => (o['bartleby_host'] = 'x')), '/bartleby_host'],
    ['missing key', withChange((o) => delete o['checkout_path']), '/checkout_path'],
    ['wrong version', withChange((o) => (o['version'] = 2)), '/version'],
    ['empty checkout', withChange((o) => (o['checkout_path'] = '')), '/checkout_path'],
    ['no repos', withChange((o) => (o['repos'] = [])), '/repos'],
    [
      'duplicate repo',
      withChange((o) =>
        (o['repos'] as unknown[]).push({ project: 'metarouter/ion', default_branch: 'x', test_only: false }),
      ),
      '/repos/3/project',
    ],
    [
      'bad project name',
      withChange((o) => (((o['repos'] as { project: string }[])[1] as { project: string }).project = 'noslash')),
      '/repos/1/project',
    ],
    [
      'branch with a space',
      withChange(
        (o) => (((o['repos'] as { default_branch: string }[])[1] as { default_branch: string }).default_branch = 'a b'),
      ),
      '/repos/1/default_branch',
    ],
    [
      'empty branch',
      withChange(
        (o) => (((o['repos'] as { default_branch: string }[])[0] as { default_branch: string }).default_branch = ''),
      ),
      '/repos/0/default_branch',
    ],
    [
      'non-boolean test_only',
      withChange((o) => (((o['repos'] as { test_only: unknown }[])[2] as { test_only: unknown }).test_only = 'yes')),
      '/repos/2/test_only',
    ],
    [
      'unknown repo key',
      withChange((o) => (((o['repos'] as Record<string, unknown>[])[0] as Record<string, unknown>)['extra'] = 1)),
      '/repos/0/extra',
    ],
  ];
  for (const [name, text, pointer] of cases) {
    it(`names ${pointer} for ${name}`, () => {
      assert.equal(fieldOf(text), pointer);
    });
  }

  it('refuses text that is not JSON or not an object', () => {
    assert.equal(fieldOf('{nope'), '');
    assert.equal(fieldOf('[]'), '');
  });
});

describe('repoFor', () => {
  it('finds a configured repo', () => {
    assert.equal(repoFor(DEFAULT_ENGINE_SETTINGS, 'metarouter/roost').default_branch, 'master');
  });

  it('throws for an unknown project', () => {
    assert.throws(
      () => repoFor(DEFAULT_ENGINE_SETTINGS, 'nope/nope'),
      (e) => e instanceof UnknownRepoError && e.project === 'nope/nope',
    );
  });
});

describe('engine settings bartleby section', () => {
  afterEach(() => restoreRoot());

  it('defaults the ssh host when the section is absent and takes a given one', () => {
    const base = structuredClone(DEFAULT_ENGINE_SETTINGS) as unknown as Record<string, unknown>;
    delete base['bartleby'];
    assert.equal(parseEngineSettings(JSON.stringify(base)).bartleby.ssh_host, 'bartleby.local');
    assert.equal(
      parseEngineSettings(withChange((o) => (o['bartleby'] = { ssh_host: 'build-box.example' }))).bartleby.ssh_host,
      'build-box.example',
    );
  });

  for (const bad of ['a b', '', 'host;rm', '-o ProxyCommand=x', 'host\n', 5]) {
    it(`refuses the ssh host ${JSON.stringify(bad)}`, () => {
      assert.equal(fieldOf(withChange((o) => (o['bartleby'] = { ssh_host: bad }))), '/bartleby/ssh_host');
    });
  }

  it('refuses unknown keys in the section and a non-object section', () => {
    assert.equal(fieldOf(withChange((o) => (o['bartleby'] = { ssh_host: 'x', run_limit: 2 }))), '/bartleby/run_limit');
    assert.equal(fieldOf(withChange((o) => (o['bartleby'] = 'x'))), '/bartleby');
  });

  it('omits the section from the file while the host is the default and keeps another host', async () => {
    tempRoot();
    await updateEngineSetting({ field: 'run_limit_mac', value: 3 });
    const written = JSON.parse(await fs.readFile(engineSettingsPath(), 'utf8')) as Record<string, unknown>;
    assert.ok(!('bartleby' in written));
    written['bartleby'] = { ssh_host: 'build-box.example' };
    await fs.writeFile(engineSettingsPath(), JSON.stringify(written));
    await updateEngineSetting({ field: 'run_limit_mac', value: 4 });
    const again = JSON.parse(await fs.readFile(engineSettingsPath(), 'utf8')) as { bartleby: { ssh_host: string } };
    assert.equal(again.bartleby.ssh_host, 'build-box.example');
  });
});
