import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { appSupportDir } from '../src/paths.js';
import { LAUNCHER_MARKER } from '../src/service/launcher.js';
import { checkRetired, type RetirementCheck } from '../scripts/retire-poc/check.js';
import { retirementDir } from '../scripts/retire-poc/deps.js';
import { run } from '../scripts/retire-poc/cli.js';
import { retireMac } from '../scripts/retire-poc/retire-mac.js';
import { finishRetirement } from '../scripts/retire-poc/finish.js';
import {
  initMapsRepo,
  makeRig,
  mergeRemoval,
  PLIST_LABELS,
  result,
  writeReport,
  type RetireRig,
} from './support/retire-rig.js';
import { restoreRoot } from './support/temp-root.js';

const IDS = [
  'launchd-plists',
  'launchd-loaded',
  'swiftbar',
  'claude-plugin',
  'no-global-guard',
  'command',
  'poc-audit',
  'poc-home',
  'poc-worktrees',
  'maps-tree',
  'bartleby',
  'engine',
];

async function retired(): Promise<RetireRig> {
  const rig = makeRig();
  writeReport('ready', '- [x] done');
  const { origin } = await initMapsRepo(rig);
  await retireMac(rig.d, { yes: true, dropShortcutToken: false });
  await mergeRemoval(rig, origin, true);
  await finishRetirement(rig.d, { yes: true });
  rig.out.length = 0;
  rig.calls.length = 0;
  return rig;
}

function failing(results: RetirementCheck[]): string[] {
  return results.filter((r) => !r.pass).map((r) => r.id);
}

const settingsFile = (rig: RetireRig): string => path.join(rig.claudeDir, 'settings.json');

describe('checkRetired on a clean retirement', () => {
  afterEach(restoreRoot);

  it('passes every check in the plan order and writes the JSON result', async () => {
    const rig = await retired();
    rig.d.service = () => rig.sys.deps({ run: rig.d.run, claudeBin: '/fake/claude' });
    const results = await checkRetired(rig.d, { bartleby: false });
    assert.deepEqual(
      results.map((r) => r.id),
      IDS,
    );
    assert.deepEqual(failing(results), ['bartleby']);
    assert.equal(results.find((r) => r.id === 'bartleby')?.why, 'not checked');
    const file = path.join(retirementDir(), 'check-202612151200.json');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), results);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  });

  it('passes the Bartleby check when the remote audit is clean, and fails it on a leftover', async () => {
    const rig = await retired();
    const orig = rig.d.run;
    let stdout = '{"findings":[],"counts":{"fail":0,"warn":0}}';
    rig.d.run = (cmd, args, o) => (cmd === 'ssh' ? Promise.resolve(result(0, stdout)) : orig(cmd, args, o));
    assert.deepEqual(failing(await checkRetired(rig.d, { bartleby: true })), []);
    stdout = JSON.stringify({
      findings: [{ severity: 'warn', rule: 'poc-leftover', path: '/srv/quickwin/maps', detail: 'd' }],
      counts: { fail: 0, warn: 1 },
    });
    const results = await checkRetired(rig.d, { bartleby: true });
    assert.deepEqual(failing(results), ['bartleby']);
    assert.match(results.find((r) => r.id === 'bartleby')?.why ?? '', /poc-leftover/);
  });

  it('exits 0 from the check command only when every check passes', async () => {
    const rig = await retired();
    const orig = rig.d.run;
    rig.d.run = (cmd, args, o) =>
      cmd === 'ssh' ? Promise.resolve(result(0, '{"findings":[],"counts":{"fail":0,"warn":0}}')) : orig(cmd, args, o);
    assert.equal(await run(['check'], rig.d), 0);
    assert.equal(rig.out.filter((l) => l.startsWith('pass  ')).length, 12);
    assert.equal(await run(['check', '--no-bartleby'], rig.d), 1);
    assert.ok(rig.out.includes('FAIL  bartleby: not checked'));
  });
});

describe('checkRetired fails each check on its own', () => {
  afterEach(restoreRoot);

  async function only(id: string, damage: (rig: RetireRig) => unknown): Promise<string> {
    const rig = await retired();
    await damage(rig);
    const results = await checkRetired(rig.d, { bartleby: false });
    assert.deepEqual(
      failing(results).filter((f) => f !== 'bartleby'),
      [id],
      JSON.stringify(results),
    );
    return results.find((r) => r.id === id)?.why ?? '';
  }

  it('launchd-plists: a com.mike.friday plist is back', async () => {
    const why = await only('launchd-plists', (rig) => {
      fs.writeFileSync(path.join(rig.home, 'Library', 'LaunchAgents', 'com.mike.friday.x.plist'), '<plist/>');
    });
    assert.match(why, /com\.mike\.friday\.x\.plist/);
  });

  it('launchd-loaded: a com.mike.friday label is still loaded', async () => {
    const why = await only('launchd-loaded', (rig) => {
      rig.sys.loaded.add(`gui/${rig.d.uid}/${PLIST_LABELS[0]}`);
    });
    assert.match(why, /still loaded: com\.mike\.friday\.pipeline-watch/);
  });

  it('swiftbar: the plugin folder still holds a Friday file', async () => {
    const why = await only('swiftbar', (rig) => {
      const dir = path.join(rig.home, 'sb');
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'x.sh'), '#!/bin/sh\nfriday inbox\n');
      rig.sys.swiftbarDir = dir;
    });
    assert.match(why, /x\.sh/);
  });

  it('swiftbar: fails when PluginDirectory names a folder that no longer exists', async () => {
    const why = await only('swiftbar', (rig) => {
      rig.sys.swiftbarDir = path.join(rig.home, 'gone');
    });
    assert.match(why, /no longer exists/);
  });

  it('swiftbar: passes with another plugin in the folder', async () => {
    const rig = await retired();
    const dir = path.join(rig.home, 'sb');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'other.sh'), '#!/bin/sh\necho hi\n');
    rig.sys.swiftbarDir = dir;
    const r = (await checkRetired(rig.d, { bartleby: false })).find((c) => c.id === 'swiftbar');
    assert.equal(r?.pass, true);
  });

  const plugin: [string, (rig: RetireRig) => unknown, RegExp][] = [
    [
      'the plugin is still installed',
      (rig: RetireRig) =>
        fs.writeFileSync(
          path.join(rig.claudeDir, 'plugins', 'installed_plugins.json'),
          JSON.stringify({ plugins: { 'friday@mike-maps': [] } }),
        ),
      /still installed/,
    ],
    [
      'enabledPlugins still lists it',
      (rig: RetireRig) =>
        fs.writeFileSync(settingsFile(rig), JSON.stringify({ enabledPlugins: { 'friday@mike-maps': false } })),
      /still lists friday@mike-maps/,
    ],
    [
      'the mike-maps marketplace is still known',
      (rig: RetireRig) =>
        fs.writeFileSync(settingsFile(rig), JSON.stringify({ extraKnownMarketplaces: { 'mike-maps': {} } })),
      /mike-maps marketplace/,
    ],
    [
      'a plugin data folder remains',
      (rig: RetireRig) =>
        fs.mkdirSync(path.join(rig.claudeDir, 'plugins', 'data', 'friday-inline'), { recursive: true }),
      /friday-inline remains/,
    ],
  ];
  for (const [name, damage, pattern] of plugin) {
    it(`claude-plugin: ${name}`, async () => {
      assert.match(await only('claude-plugin', damage), pattern);
    });
  }

  const hooks: [string, string][] = [
    ['settings.json', 'node /x/plugins/friday/dist/hooks/merge-guard.js'],
    ['settings.json', '/anything/merge-guard'],
    ['settings.json', '/Users/m/plugins/friday/bin/guard'],
    ['settings.local.json', 'merge-guard'],
    ['settings.local.json', 'sh /plugins/friday/x'],
  ];
  for (const [file, hook] of hooks) {
    it(`no-global-guard: ${file} with a hook command ${hook}`, async () => {
      const why = await only('no-global-guard', (rig) => {
        fs.writeFileSync(
          path.join(rig.claudeDir, file),
          JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: hook }] }] } }),
        );
      });
      assert.match(why, new RegExp(file.replace('.', '\\.')));
    });
  }

  it('no-global-guard: names every hook event, not only PreToolUse', async () => {
    await only('no-global-guard', (rig) => {
      fs.writeFileSync(
        settingsFile(rig),
        JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'merge-guard' }] }] } }),
      );
    });
  });

  it('no-global-guard: passes for unrelated hooks and for missing settings files', async () => {
    const rig = await retired();
    fs.rmSync(settingsFile(rig));
    const results = await checkRetired(rig.d, { bartleby: false });
    assert.equal(results.find((r) => r.id === 'no-global-guard')?.pass, true);
    fs.writeFileSync(
      settingsFile(rig),
      JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: '/usr/bin/true' }] }] } }),
    );
    assert.equal((await checkRetired(rig.d, { bartleby: false })).find((r) => r.id === 'no-global-guard')?.pass, true);
  });

  it('no-global-guard: ignores a hook-looking string outside the hooks key', async () => {
    const rig = await retired();
    fs.writeFileSync(settingsFile(rig), JSON.stringify({ note: 'merge-guard', hooks: {} }));
    assert.equal((await checkRetired(rig.d, { bartleby: false })).find((r) => r.id === 'no-global-guard')?.pass, true);
  });

  it('command: the launcher still has a POC= line', async () => {
    const why = await only('command', (rig) => {
      const file = path.join(rig.home, '.local', 'bin', 'friday');
      fs.writeFileSync(file, `#!/bin/sh\n${LAUNCHER_MARKER}\nPOC='/gone/plugins/friday/bin/friday'\n`);
    });
    assert.match(why, /POC= line/);
    assert.match(why, /plugins\/friday/);
  });

  it('command: the command is the POC symlink again', async () => {
    const why = await only('command', (rig) => {
      const file = path.join(rig.home, '.local', 'bin', 'friday');
      fs.rmSync(file);
      fs.symlinkSync('/nonexistent', file);
    });
    assert.match(why, /not the v1 launcher file/);
  });

  it('command: the install record still names a poc_bin', async () => {
    const why = await only('command', () => {
      const file = path.join(appSupportDir(), 'install.json');
      const body = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
      body['poc_bin'] = '/x/plugins/friday/bin/friday';
      fs.writeFileSync(file, JSON.stringify(body));
    });
    assert.match(why, /poc_bin/);
  });

  it('command: there is no friday command at all', async () => {
    const why = await only('command', (rig) => fs.rmSync(path.join(rig.home, '.local', 'bin', 'friday')));
    assert.match(why, /does not exist/);
  });

  it('poc-audit: the audit still finds the POC command', async () => {
    const rig = await retired();
    fs.mkdirSync(path.join(rig.mapsRoot, 'plugins', 'friday', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(rig.mapsRoot, 'plugins', 'friday', 'bin', 'friday'), '#!/bin/sh\n', { mode: 0o755 });
    const r = (await checkRetired(rig.d, { bartleby: false })).find((c) => c.id === 'poc-audit');
    assert.equal(r?.pass, false);
    assert.match(r?.why ?? '', /still finds the POC/);
  });

  it('poc-home: the POC folder still exists', async () => {
    const why = await only('poc-home', (rig) => fs.mkdirSync(rig.pocHome));
    assert.match(why, /still exists/);
  });

  it('poc-home: the archive lacks state.db or holds a shortcut-token', async () => {
    const rig = await retired();
    const archive = path.join(appSupportDir(), 'poc-archive', '202612151200');
    fs.writeFileSync(path.join(archive, 'shortcut-token'), 'x');
    fs.rmSync(path.join(archive, 'state.db'));
    const r = (await checkRetired(rig.d, { bartleby: false })).find((c) => c.id === 'poc-home');
    assert.equal(r?.pass, false);
    assert.match(r?.why ?? '', /no state\.db/);
    assert.match(r?.why ?? '', /shortcut-token/);
  });

  it('poc-worktrees: a clone still lists a worktree under the POC folder', async () => {
    const why = await only('poc-worktrees', (rig) => {
      fs.mkdirSync(rig.clones.ion, { recursive: true });
      rig.worktrees.set(rig.clones.ion, [rig.clones.ion, path.join(rig.pocHome, 'worktrees', 'ion', 'a')]);
    });
    assert.match(why, /worktrees\/ion\/a/);
  });

  it('poc-worktrees: skips a clone that no longer exists and fails on a git error', async () => {
    const rig = await retired();
    assert.equal((await checkRetired(rig.d, { bartleby: false })).find((c) => c.id === 'poc-worktrees')?.pass, true);
    fs.mkdirSync(rig.clones.ion, { recursive: true });
    const orig = rig.d.run;
    rig.d.run = (cmd, args, o) =>
      cmd === 'git' && args.includes('list') ? Promise.resolve(result(128)) : orig(cmd, args, o);
    const r = (await checkRetired(rig.d, { bartleby: false })).find((c) => c.id === 'poc-worktrees');
    assert.equal(r?.pass, false);
    assert.match(r?.why ?? '', /exited 128/);
  });

  it('maps-tree: the working tree has plugins/friday again', async () => {
    const why = await only('maps-tree', (rig) =>
      fs.mkdirSync(path.join(rig.mapsRoot, 'plugins', 'friday'), { recursive: true }),
    );
    assert.match(why, /working tree still has plugins\/friday/);
  });

  it('maps-tree: package.json keeps a friday script, and a marketplace file lists friday', async () => {
    const rig = await retired();
    fs.writeFileSync(
      path.join(rig.mapsRoot, 'package.json'),
      JSON.stringify({ scripts: { 'build:friday': 'x', 'test:friday': 'y' } }),
    );
    fs.mkdirSync(path.join(rig.mapsRoot, '.claude-plugin'));
    fs.writeFileSync(
      path.join(rig.mapsRoot, '.claude-plugin', 'marketplace.json'),
      JSON.stringify({ plugins: [{ name: 'friday' }] }),
    );
    const r = (await checkRetired(rig.d, { bartleby: false })).find((c) => c.id === 'maps-tree');
    assert.equal(r?.pass, false);
    assert.match(r?.why ?? '', /build:friday/);
    assert.match(r?.why ?? '', /test:friday/);
    assert.match(r?.why ?? '', /marketplace file still lists friday/);
  });

  it('maps-tree: origin/main still has plugins/friday', async () => {
    const rig = makeRig();
    writeReport('ready', '- [x] done');
    await initMapsRepo(rig);
    await retireMac(rig.d, { yes: true, dropShortcutToken: false });
    const r = (await checkRetired(rig.d, { bartleby: false })).find((c) => c.id === 'maps-tree');
    assert.equal(r?.pass, false);
    assert.match(r?.why ?? '', /origin\/main still has plugins\/friday/);
  });

  it('engine: the v1 engine does not answer', async () => {
    const why = await only('engine', (rig) => {
      rig.sys.engineAnswers = false;
    });
    assert.match(why, /not answering/);
  });
});

describe('checkRetired without a retirement state', () => {
  afterEach(restoreRoot);

  it('fails the state-dependent checks and says to run the mac step', async () => {
    const rig = makeRig();
    const results = await checkRetired(rig.d, { bartleby: false });
    for (const id of ['poc-home', 'poc-worktrees', 'maps-tree']) {
      const r = results.find((c) => c.id === id);
      assert.equal(r?.pass, false, id);
      assert.match(r?.why ?? '', /run the mac step first/);
    }
  });

  it('turns a throwing check into a failure and still runs the rest', async () => {
    const rig = await retired();
    fs.writeFileSync(path.join(rig.claudeDir, 'plugins', 'installed_plugins.json'), '{broken');
    const results = await checkRetired(rig.d, { bartleby: false });
    const r = results.find((c) => c.id === 'claude-plugin');
    assert.equal(r?.pass, false);
    assert.match(r?.why ?? '', /the check could not run/);
    assert.equal(results.length, IDS.length);
  });
});

describe('the check command exit codes', () => {
  afterEach(restoreRoot);

  it('rejects an unknown command or option with a usage error', async () => {
    const rig = makeRig();
    await assert.rejects(run(['bogus'], rig.d), /Usage: npm run retire-poc/);
    await assert.rejects(run([], rig.d), /Usage/);
    await assert.rejects(run(['check', '--yes'], rig.d), /Unknown option --yes/);
    await assert.rejects(run(['plan', '--yes'], rig.d), /Unknown option/);
    await assert.rejects(run(['mac', '--no-bartleby'], rig.d), /Unknown option/);
  });
});
