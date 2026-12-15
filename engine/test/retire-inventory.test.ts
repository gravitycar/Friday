import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { inventoryPoc } from '../scripts/retire-poc/inventory.js';
import { makeRig, PLIST_LABELS } from './support/retire-rig.js';
import { restoreRoot } from './support/temp-root.js';

describe('inventoryPoc', () => {
  afterEach(restoreRoot);

  it('lists the launchd labels, loaded jobs, SwiftBar link and Claude plugin', async () => {
    const rig = makeRig();
    const inv = await inventoryPoc(rig.d, null);
    assert.deepEqual(
      inv.plists.map((p) => p.label),
      [...PLIST_LABELS].sort(),
    );
    assert.deepEqual(inv.loaded.sort(), [...PLIST_LABELS].sort());
    assert.equal(inv.swiftbar.dir, rig.swiftbarDir);
    assert.deepEqual(inv.swiftbar.fridayFiles, [path.join(rig.swiftbarDir, 'friday.1m.sh')]);
    assert.deepEqual(inv.swiftbar.otherFiles, []);
    assert.equal(inv.plugin.installed, true);
    assert.equal(inv.plugin.marketplaceOnlyFriday, true);
    assert.deepEqual(inv.plugin.dataDirs, [
      path.join(rig.claudeDir, 'plugins', 'data', 'friday-mike-maps'),
      path.join(rig.claudeDir, 'plugins', 'data', 'friday-inline'),
    ]);
    assert.equal(inv.shortcutTokenFile, true);
  });

  it('takes the POC folder from FRIDAY_HOME in the first plist', async () => {
    const rig = makeRig();
    const alt = path.join(rig.home, 'custom-poc');
    fs.mkdirSync(alt);
    for (const label of PLIST_LABELS) rig.writePlist(label, alt);
    const inv = await inventoryPoc(rig.d, null);
    assert.equal(inv.pocHome, alt);
  });

  it('falls back to ~/.friday when the plist has no usable FRIDAY_HOME, and gives null when the folder is absent', async () => {
    const rig = makeRig();
    for (const label of PLIST_LABELS) rig.writePlist(label, 'relative/path');
    assert.equal((await inventoryPoc(rig.d, null)).pocHome, rig.pocHome);
    fs.rmSync(rig.pocHome, { recursive: true, force: true });
    const inv = await inventoryPoc(rig.d, null);
    assert.equal(inv.pocHome, null);
    assert.deepEqual(inv.worktrees, []);
    assert.equal(inv.shortcutTokenFile, false);
  });

  it("finds the POC worktrees under the POC folder and not Mike's own", async () => {
    const rig = makeRig();
    const inv = await inventoryPoc(rig.d, null);
    assert.deepEqual(inv.worktrees, [
      { clone: rig.clones.ion, path: path.join(rig.pocHome, 'worktrees', 'ion', 'a') },
      { clone: rig.clones.ion, path: path.join(rig.pocHome, 'worktrees', 'ion', 'b') },
    ]);
    assert.ok(!inv.worktrees.some((w) => w.path === rig.mikeWorktree || w.path === rig.clones.ion));
  });

  it('reads the clones from config.json, expanding ~, and asks git only about those', async () => {
    const rig = makeRig();
    const inv = await inventoryPoc(rig.d, null);
    assert.deepEqual(inv.clones, [rig.clones.ion, rig.clones.roost]);
    const gitCalls = rig.calls.filter((c) => c.startsWith('git '));
    assert.deepEqual(gitCalls.sort(), [
      `git -C ${rig.clones.ion} worktree list --porcelain`,
      `git -C ${rig.clones.roost} worktree list --porcelain`,
    ]);
  });

  it('leaves out a worktree that only looks like it is under the POC folder', async () => {
    const rig = makeRig();
    const outside = path.join(rig.home, 'outside-target');
    fs.mkdirSync(outside);
    fs.mkdirSync(path.join(rig.pocHome, 'worktrees', 'ion'), { recursive: true });
    const link = path.join(rig.pocHome, 'worktrees', 'ion', 'linked');
    fs.symlinkSync(outside, link);
    rig.worktrees.set(rig.clones.ion, [
      rig.clones.ion,
      link,
      `${rig.pocHome}/worktrees/../../mike-worktrees/ion-feature`,
      `${rig.pocHome}-other/worktrees/ion/a`,
    ]);
    const inv = await inventoryPoc(rig.d, null);
    assert.deepEqual(inv.worktrees, []);
  });

  it('ignores a clone whose git listing fails', async () => {
    const rig = makeRig();
    rig.worktrees.delete(rig.clones.roost);
    const orig = rig.d.run;
    rig.d.run = (cmd, args, o) => {
      if (cmd === 'git' && args[1] === rig.clones.roost) return Promise.resolve({ ...fail(), code: 128 });
      return orig(cmd, args, o);
    };
    const inv = await inventoryPoc(rig.d, null);
    assert.equal(inv.worktrees.length, 2);
  });

  it('keeps no clones when config.json is unreadable', async () => {
    const rig = makeRig();
    fs.writeFileSync(path.join(rig.pocHome, 'config.json'), '{bad');
    const inv = await inventoryPoc(rig.d, null);
    assert.deepEqual(inv.clones, []);
    assert.deepEqual(inv.worktrees, []);
  });

  it('separates a Friday SwiftBar file from another plugin in the same folder', async () => {
    const rig = makeRig({ otherSwiftbarFile: true });
    const inv = await inventoryPoc(rig.d, null);
    assert.deepEqual(inv.swiftbar.fridayFiles, [path.join(rig.swiftbarDir, 'friday.1m.sh')]);
    assert.deepEqual(inv.swiftbar.otherFiles, [path.join(rig.swiftbarDir, 'other.5m.sh')]);
  });

  it('counts a regular file that runs friday inbox as a Friday file', async () => {
    const rig = makeRig();
    fs.writeFileSync(path.join(rig.swiftbarDir, 'copy.1m.sh'), '#!/bin/sh\nfriday inbox\n');
    const inv = await inventoryPoc(rig.d, null);
    assert.ok(inv.swiftbar.fridayFiles.includes(path.join(rig.swiftbarDir, 'copy.1m.sh')));
  });

  it('reports no SwiftBar folder when PluginDirectory is unset', async () => {
    const rig = makeRig();
    rig.sys.swiftbarDir = null;
    const inv = await inventoryPoc(rig.d, null);
    assert.deepEqual(inv.swiftbar, { dir: null, fridayFiles: [], otherFiles: [] });
  });

  it('reports the plugin as not installed and the marketplace as shared', async () => {
    const rig = makeRig({ noPlugin: true, secondMarketplacePlugin: true });
    const inv = await inventoryPoc(rig.d, null);
    assert.equal(inv.plugin.installed, false);
    assert.equal(inv.plugin.marketplaceOnlyFriday, false);
  });

  it('treats a missing marketplace file as friday-only', async () => {
    const rig = makeRig();
    fs.rmSync(path.join(rig.mapsRoot, '.claude-plugin'), { recursive: true });
    assert.equal((await inventoryPoc(rig.d, null)).plugin.marketplaceOnlyFriday, true);
  });

  it('finds the maps root four folders above the POC command', async () => {
    const rig = makeRig();
    const inv = await inventoryPoc(rig.d, null);
    assert.equal(inv.mapsRoot, rig.mapsRoot);
    assert.equal(inv.pocBin, rig.poc.pocBin);
  });

  it('uses the saved maps root once the POC command is gone', async () => {
    const rig = makeRig();
    fs.rmSync(path.join(rig.mapsRoot, 'plugins'), { recursive: true });
    fs.rmSync(path.join(rig.home, '.local'), { recursive: true });
    const saved = {
      version: 1 as const,
      stamp: 's',
      pocHome: rig.pocHome,
      mapsRoot: '/saved/maps',
      clones: [],
      steps: {},
    };
    const inv = await inventoryPoc(rig.d, saved);
    assert.equal(inv.pocBin, null);
    assert.equal(inv.mapsRoot, '/saved/maps');
  });

  it('reports a live lock for a running pid and ignores a dead or malformed one', async () => {
    const rig = makeRig();
    const locks = path.join(rig.pocHome, 'locks');
    fs.writeFileSync(path.join(locks, 'live.lock'), `${process.pid}\n`);
    fs.writeFileSync(path.join(locks, 'dead.lock'), '2147483646\n');
    fs.writeFileSync(path.join(locks, 'junk.lock'), 'not a pid');
    fs.writeFileSync(path.join(locks, 'note.txt'), `${process.pid}`);
    const inv = await inventoryPoc(rig.d, null);
    assert.deepEqual(inv.liveLocks, [{ file: path.join(locks, 'live.lock'), pid: process.pid }]);
  });

  it('counts a running POC command found by pgrep, but never this process', async () => {
    const rig = makeRig();
    rig.pgrepOut = `4242\n${process.pid}\n`;
    const inv = await inventoryPoc(rig.d, null);
    assert.deepEqual(inv.liveLocks, [{ file: '(pgrep)', pid: 4242 }]);
    assert.ok(rig.calls.includes('pgrep -f plugins/friday/dist/src/cli.js'));
  });

  it('is read-only: no file changes and no command that writes', async () => {
    const rig = makeRig();
    const before = tree(rig.home);
    await inventoryPoc(rig.d, null);
    assert.deepEqual(tree(rig.home), before);
    assert.ok(!rig.calls.some((c) => /bootout|worktree remove|prune|delete|uninstall|pkill/.test(c)));
    assert.ok(!rig.calls.some((c) => c.includes('shortcut-token')));
  });
});

function fail() {
  return { code: 1, signal: null, stdout: '', stderr: '', timedOut: false, aborted: false, overflowed: false };
}

function tree(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      out.push(`${p} ${e.isSymbolicLink() ? 'link' : e.isDirectory() ? 'dir' : fs.statSync(p).size}`);
      if (e.isDirectory()) walk(p);
    }
  };
  walk(root);
  return out.sort();
}
