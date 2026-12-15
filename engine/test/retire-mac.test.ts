import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { appSupportDir } from '../src/paths.js';
import { loadState, statePath } from '../scripts/retire-poc/deps.js';
import { checkRetired } from '../scripts/retire-poc/check.js';
import { describePlan, retireMac, RetireRefusedError } from '../scripts/retire-poc/retire-mac.js';
import {
  makeRig,
  PLIST_LABELS,
  TOKEN_TEXT,
  writeReport,
  type RetireRig,
  type RigOptions,
} from './support/retire-rig.js';
import { restoreRoot } from './support/temp-root.js';

const READY = '- [x] done';
const YES = { yes: true, dropShortcutToken: false };

function ready(opts: RigOptions = {}): RetireRig {
  const rig = makeRig(opts);
  writeReport('ready', READY);
  return rig;
}

function snapshot(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      out.push(`${p}${e.isSymbolicLink() ? ' link' : ''}`);
      if (e.isDirectory()) walk(p);
    }
  };
  walk(root);
  return out.sort();
}

const WRITING = /bootout|worktree remove|worktree prune|defaults delete|pkill|plugin uninstall|marketplace remove/;

describe('retireMac without --yes', () => {
  afterEach(restoreRoot);

  it('prints a numbered plan and changes nothing', async () => {
    const rig = ready();
    const before = snapshot(rig.home);
    const supportBefore = snapshot(appSupportDir());
    const inv = await retireMac(rig.d, { yes: false, dropShortcutToken: false });
    assert.deepEqual(snapshot(rig.home), before);
    assert.deepEqual(snapshot(appSupportDir()), supportBefore);
    assert.ok(!fs.existsSync(statePath()));
    assert.ok(!rig.calls.some((c) => WRITING.test(c)));
    assert.equal(rig.sys.loaded.size, PLIST_LABELS.length);
    assert.equal(inv.worktrees.length, 2);
    assert.ok(rig.out.some((l) => /^\s+1\. Unload and delete 2 POC launchd job/.test(l)));
    assert.ok(rig.out.some((l) => /Nothing was changed/.test(l)));
  });

  it('describes every part of the plan from the inventory', async () => {
    const rig = ready();
    await retireMac(rig.d, { yes: false, dropShortcutToken: false });
    const text = rig.out.join('\n');
    for (const piece of [
      'com.mike.friday.pipeline-watch',
      'friday.1m.sh',
      'unset SwiftBar PluginDirectory',
      'friday@mike-maps',
      'mike-maps marketplace',
      'friday-inline',
      'Remove 2 POC worktree(s)',
      'delete shortcut-token',
    ]) {
      assert.ok(text.includes(piece), piece);
    }
  });

  it('does not offer to unset SwiftBar when another plugin shares the folder', async () => {
    const rig = ready({ otherSwiftbarFile: true });
    const inv = await retireMac(rig.d, { yes: false, dropShortcutToken: false });
    assert.ok(!describePlan(inv).join('\n').includes('PluginDirectory'));
  });

  it('still refuses first when a refusal applies', async () => {
    const rig = ready();
    rig.sys.engineAnswers = false;
    await assert.rejects(retireMac(rig.d, { yes: false, dropShortcutToken: false }), RetireRefusedError);
  });
});

describe('retireMac --yes order', () => {
  afterEach(restoreRoot);

  it('unloads each launchd job before deleting its plist', async () => {
    const rig = ready();
    const agents = path.join(rig.home, 'Library', 'LaunchAgents');
    await retireMac(rig.d, YES);
    const boots = rig.events.filter((e) => e.startsWith('bootout'));
    assert.deepEqual(boots.map((e) => e.split(' ')[1]).sort(), [...PLIST_LABELS].sort());
    for (const e of boots) assert.match(e, /plist-present=true$/);
    for (const label of PLIST_LABELS) assert.ok(!fs.existsSync(path.join(agents, `${label}.plist`)));
    assert.equal(rig.sys.loaded.size, 0);
  });

  it('removes only POC launchd plists', async () => {
    const rig = ready();
    const keep = path.join(rig.home, 'Library', 'LaunchAgents', 'com.example.other.plist');
    fs.writeFileSync(keep, '<plist/>');
    await retireMac(rig.d, YES);
    assert.ok(fs.existsSync(keep));
    assert.ok(!rig.calls.some((c) => c.includes('com.example.other')));
  });

  it('unloads a job that is loaded but has no plist file', async () => {
    const rig = ready();
    rig.sys.loaded.add(`gui/${rig.d.uid}/com.mike.friday.orphan`);
    await retireMac(rig.d, YES);
    assert.ok(rig.events.some((e) => e.startsWith('bootout com.mike.friday.orphan')));
  });

  it('uninstalls the plugin, then removes the marketplace, then the plugin data', async () => {
    const rig = ready();
    await retireMac(rig.d, YES);
    const claude = rig.calls.filter((c) => c.startsWith('/fake/claude'));
    assert.deepEqual(claude, [
      '/fake/claude plugin uninstall friday@mike-maps --scope user',
      '/fake/claude plugin marketplace remove mike-maps',
    ]);
    for (const name of ['friday-mike-maps', 'friday-inline']) {
      assert.ok(!fs.existsSync(path.join(rig.claudeDir, 'plugins', 'data', name)));
    }
    assert.ok(fs.existsSync(path.join(rig.claudeDir, 'plugins', 'data', 'other-plugin')));
  });

  it('removes the worktrees and prunes before the state folder goes', async () => {
    const rig = ready();
    await retireMac(rig.d, YES);
    const removes = rig.events.filter((e) => e.startsWith('worktree-remove'));
    assert.equal(removes.length, 2);
    for (const e of removes) assert.match(e, /home-present=true$/);
    assert.deepEqual(
      rig.events.filter((e) => e.startsWith('worktree-prune')),
      [`worktree-prune ${rig.clones.ion}`],
    );
    assert.ok(!fs.existsSync(rig.pocHome));
  });

  it('runs the steps in the plan order', async () => {
    const rig = ready();
    await retireMac(rig.d, YES);
    const at = (needle: RegExp): number => rig.calls.findIndex((c) => needle.test(c));
    assert.ok(at(/bootout/) < at(/defaults delete/));
    assert.ok(at(/defaults delete/) < at(/pkill/));
    assert.ok(at(/pkill/) < at(/plugin uninstall/));
    assert.ok(at(/plugin uninstall/) < at(/marketplace remove/));
    assert.ok(at(/marketplace remove/) < at(/worktree remove/));
  });

  it('saves the state before changing anything and marks the step at the end', async () => {
    const rig = ready();
    const seen: boolean[] = [];
    const orig = rig.d.run;
    rig.d.run = (cmd, args, o) => {
      if (cmd === '/bin/launchctl' && args[0] === 'bootout') seen.push(fs.existsSync(statePath()));
      return orig(cmd, args, o);
    };
    rig.d.service = () => rig.sys.deps({ run: rig.d.run, claudeBin: '/fake/claude' });
    await retireMac(rig.d, YES);
    assert.ok(seen.length > 0 && seen.every(Boolean));
    const state = await loadState();
    assert.equal(state?.pocHome, rig.pocHome);
    assert.equal(state?.mapsRoot, rig.mapsRoot);
    assert.equal(state?.stamp, '202612151200');
    assert.deepEqual(state?.clones, [rig.clones.ion, rig.clones.roost]);
    assert.equal(state?.steps.mac, '2026-12-15T12:00:00.000Z');
    assert.equal(fs.statSync(statePath()).mode & 0o777, 0o600);
  });

  it('keeps the first stamp and earlier steps when run again', async () => {
    const rig = ready();
    await retireMac(rig.d, YES);
    const first = await loadState();
    rig.d.now = () => new Date('2026-12-16T08:30:00.000Z');
    await retireMac(rig.d, YES);
    const second = await loadState();
    assert.equal(second?.stamp, first?.stamp);
    assert.equal(second?.pocHome, rig.pocHome);
  });
});

describe('retireMac resuming a partial removal', () => {
  afterEach(restoreRoot);

  async function interrupted(): Promise<RetireRig> {
    const rig = ready();
    await retireMac(rig.d, YES);
    fs.mkdirSync(path.join(rig.pocHome, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(rig.pocHome, 'leftover.txt'), 'left behind');
    return rig;
  }

  it('finishes the removal and marks the step when the archive holds state.db', async () => {
    const rig = await interrupted();
    const state = await loadState();
    assert.ok(state);
    delete state.steps.mac;
    fs.writeFileSync(statePath(), JSON.stringify(state));
    const archived = path.join(appSupportDir(), 'poc-archive', state.stamp, 'state.db');
    const before = fs.readFileSync(archived);
    await retireMac(rig.d, YES);
    assert.ok(!fs.existsSync(rig.pocHome));
    assert.deepEqual(fs.readFileSync(archived), before);
    assert.ok((await loadState())?.steps.mac);
  });

  it('never overwrites the earlier archive with what the interrupted folder still holds', async () => {
    const rig = await interrupted();
    const state = await loadState();
    assert.ok(state);
    delete state.steps.mac;
    fs.writeFileSync(statePath(), JSON.stringify(state));
    const archive = path.join(appSupportDir(), 'poc-archive', state.stamp);
    const archivedConfig = fs.readFileSync(path.join(archive, 'config.json'), 'utf8');
    fs.writeFileSync(path.join(rig.pocHome, 'config.json'), '{"projects":[],"replaced":true}');
    fs.writeFileSync(path.join(rig.pocHome, 'logs', 'late.log'), 'late');
    await retireMac(rig.d, YES);
    assert.equal(fs.readFileSync(path.join(archive, 'config.json'), 'utf8'), archivedConfig);
    assert.ok(!fs.existsSync(path.join(archive, 'logs', 'late.log')));
    assert.ok(!fs.existsSync(rig.pocHome));
  });

  it('still refuses a folder without state.db when no state was saved', async () => {
    const rig = ready();
    fs.rmSync(path.join(rig.pocHome, 'state.db'));
    await assert.rejects(retireMac(rig.d, YES), /holds no state\.db/);
    assert.ok(fs.existsSync(rig.pocHome));
  });

  it('still refuses when the saved state names a different folder', async () => {
    const rig = await interrupted();
    const state = await loadState();
    assert.ok(state);
    state.pocHome = path.join(rig.home, 'elsewhere');
    fs.writeFileSync(statePath(), JSON.stringify(state));
    await assert.rejects(retireMac(rig.d, YES), /holds no state\.db/);
    assert.ok(fs.existsSync(path.join(rig.pocHome, 'leftover.txt')));
  });

  it('still refuses when the saved archive has no state.db', async () => {
    const rig = await interrupted();
    const state = await loadState();
    assert.ok(state);
    fs.rmSync(path.join(appSupportDir(), 'poc-archive', state.stamp, 'state.db'));
    await assert.rejects(retireMac(rig.d, YES), /holds no state\.db/);
  });
});

describe('retireMac when state.db comes back after a finished run', () => {
  afterEach(restoreRoot);

  it('archives under a new stamp and leaves the first archive untouched', async () => {
    const rig = ready();
    await retireMac(rig.d, YES);
    const first = await loadState();
    assert.ok(first);
    const firstDir = path.join(appSupportDir(), 'poc-archive', first.stamp);
    const before = snapshotFiles(firstDir).map((f) => [f, fs.readFileSync(f).toString('hex')]);
    fs.mkdirSync(path.join(rig.pocHome, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(rig.pocHome, 'state.db'), 'new history');
    fs.writeFileSync(path.join(rig.pocHome, 'config.json'), '{"projects":[]}');
    await retireMac(rig.d, YES);
    const second = await loadState();
    assert.ok(second);
    assert.notEqual(second.stamp, first.stamp);
    assert.deepEqual(
      snapshotFiles(firstDir).map((f) => [f, fs.readFileSync(f).toString('hex')]),
      before,
    );
    const secondDir = path.join(appSupportDir(), 'poc-archive', second.stamp);
    assert.equal(fs.readFileSync(path.join(secondDir, 'state.db'), 'utf8'), 'new history');
    assert.ok(!fs.existsSync(rig.pocHome));
    assert.ok(second.steps.mac);
    const results = await checkRetired(rig.d, { bartleby: false });
    assert.equal(results.find((c) => c.id === 'poc-home')?.pass, true);
  });

  it('keeps both earlier archives byte-identical on a third run in the same minute', async () => {
    const rig = ready();
    const archiveRoot = path.join(appSupportDir(), 'poc-archive');
    const dump = (dir: string): string[][] => snapshotFiles(dir).map((f) => [f, fs.readFileSync(f).toString('hex')]);
    const comeBack = (text: string): void => {
      fs.mkdirSync(path.join(rig.pocHome, 'logs'), { recursive: true });
      fs.writeFileSync(path.join(rig.pocHome, 'state.db'), text);
      fs.writeFileSync(path.join(rig.pocHome, 'config.json'), '{"projects":[]}');
    };
    await retireMac(rig.d, YES);
    const first = await loadState();
    assert.ok(first);
    comeBack('second history');
    await retireMac(rig.d, YES);
    const second = await loadState();
    assert.ok(second);
    const firstBefore = dump(path.join(archiveRoot, first.stamp));
    const secondBefore = dump(path.join(archiveRoot, second.stamp));
    comeBack('third history');
    await retireMac(rig.d, YES);
    const third = await loadState();
    assert.ok(third);
    assert.equal(new Set([first.stamp, second.stamp, third.stamp]).size, 3);
    assert.deepEqual(dump(path.join(archiveRoot, first.stamp)), firstBefore);
    assert.deepEqual(dump(path.join(archiveRoot, second.stamp)), secondBefore);
    assert.equal(fs.readFileSync(path.join(archiveRoot, third.stamp, 'state.db'), 'utf8'), 'third history');
    assert.ok(!fs.existsSync(rig.pocHome));
  });

  it('gives each run in the same minute a different stamp, stepped forward one minute at a time', async () => {
    const rig = ready();
    await retireMac(rig.d, YES);
    const first = await loadState();
    assert.ok(first);
    assert.equal(first.stamp, '202612151200');
    fs.mkdirSync(rig.pocHome, { recursive: true });
    fs.writeFileSync(path.join(rig.pocHome, 'state.db'), 'again');
    fs.writeFileSync(path.join(rig.pocHome, 'config.json'), '{"projects":[]}');
    await retireMac(rig.d, YES);
    assert.equal((await loadState())?.stamp, '202612151201');
  });
});

describe('retireMac SwiftBar folder spelling and marketplace scope', () => {
  afterEach(restoreRoot);

  it('unsets PluginDirectory when it is stored with a trailing slash', async () => {
    const rig = ready();
    rig.sys.swiftbarDir = `${rig.swiftbarDir}/`;
    await retireMac(rig.d, YES);
    assert.ok(rig.calls.includes('defaults delete com.ameba.SwiftBar PluginDirectory'));
  });

  it('unsets PluginDirectory when it is stored with a leading tilde', async () => {
    const rig = ready();
    assert.ok(rig.swiftbarDir.startsWith(`${rig.home}${path.sep}`));
    rig.sys.swiftbarDir = `~${rig.swiftbarDir.slice(rig.home.length)}`;
    await retireMac(rig.d, YES);
    assert.ok(rig.calls.includes('defaults delete com.ameba.SwiftBar PluginDirectory'));
  });

  it('unsets PluginDirectory when it is stored through a symlink', async () => {
    const rig = ready();
    const link = path.join(rig.home, 'sb-link');
    fs.symlinkSync(rig.swiftbarDir, link);
    rig.sys.swiftbarDir = link;
    await retireMac(rig.d, YES);
    assert.ok(rig.calls.includes('defaults delete com.ameba.SwiftBar PluginDirectory'));
  });

  it('keeps the marketplace when another plugin from it is installed', async () => {
    const rig = ready();
    const file = path.join(rig.claudeDir, 'plugins', 'installed_plugins.json');
    const body = JSON.parse(fs.readFileSync(file, 'utf8')) as { plugins?: Record<string, unknown> };
    body.plugins = { ...(body.plugins ?? {}), 'other@mike-maps': [] };
    fs.writeFileSync(file, JSON.stringify(body));
    const lines: string[] = [];
    rig.d.out = (l) => lines.push(l);
    await retireMac(rig.d, { yes: false, dropShortcutToken: false });
    assert.ok(lines.some((l) => l.includes('Keep the mike-maps marketplace') && l.includes('other@mike-maps')));
    await retireMac(rig.d, YES);
    assert.ok(rig.calls.some((c) => c.includes('plugin uninstall')));
    assert.ok(!rig.calls.some((c) => c.includes('marketplace remove')));
  });
});

describe('retireMac refusals', () => {
  afterEach(restoreRoot);

  function untouched(rig: RetireRig): void {
    assert.ok(fs.existsSync(rig.pocHome));
    assert.equal(rig.sys.loaded.size, PLIST_LABELS.length);
    assert.ok(!rig.calls.some((c) => WRITING.test(c)));
    assert.ok(!fs.existsSync(statePath()));
    assert.ok(fs.existsSync(path.join(rig.home, 'Library', 'LaunchAgents', `${PLIST_LABELS[0]}.plist`)));
  }

  it('refuses when v1 is not installed', async () => {
    const rig = ready();
    fs.rmSync(path.join(appSupportDir(), 'install.json'));
    await assert.rejects(
      retireMac(rig.d, YES),
      (e) => e instanceof RetireRefusedError && /not installed/.test(e.message),
    );
    untouched(rig);
  });

  it('refuses when the v1 engine does not answer', async () => {
    const rig = ready();
    rig.sys.engineAnswers = false;
    await assert.rejects(
      retireMac(rig.d, YES),
      (e) => e instanceof RetireRefusedError && /not answering/.test(e.message),
    );
    untouched(rig);
  });

  it('refuses while a POC lock holds a live pid', async () => {
    const rig = ready();
    fs.writeFileSync(path.join(rig.pocHome, 'locks', 'run.lock'), String(process.pid));
    await assert.rejects(
      retireMac(rig.d, YES),
      (e) => e instanceof RetireRefusedError && /run is in progress/.test(e.message),
    );
    untouched(rig);
  });

  it('refuses while a POC command is running, found by pgrep', async () => {
    const rig = ready();
    rig.pgrepOut = '5151\n';
    await assert.rejects(retireMac(rig.d, YES), /pid 5151/);
    untouched(rig);
  });

  it('does not refuse for a stale lock', async () => {
    const rig = ready();
    fs.writeFileSync(path.join(rig.pocHome, 'locks', 'old.lock'), '2147483646');
    await retireMac(rig.d, YES);
    assert.ok(!fs.existsSync(rig.pocHome));
  });

  it('refuses a POC folder that is the home folder, the support folder or the root', async () => {
    for (const bad of ['home', 'support', 'root']) {
      const rig = ready();
      const target = bad === 'home' ? rig.home : bad === 'support' ? appSupportDir() : '/';
      for (const label of PLIST_LABELS) rig.writePlist(label, target);
      fs.writeFileSync(path.join(target === '/' ? rig.home : target, 'state.db'), 'x');
      await assert.rejects(retireMac(rig.d, YES), RetireRefusedError, bad);
      assert.ok(fs.existsSync(path.join(rig.home, 'Library')), bad);
      assert.ok(!rig.calls.some((c) => WRITING.test(c)), bad);
      restoreRoot();
    }
  });

  it('refuses a POC folder outside the home folder and removes nothing', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-outside-'));
    fs.writeFileSync(path.join(outside, 'state.db'), 'x');
    const rig = ready();
    for (const label of PLIST_LABELS) rig.writePlist(label, outside);
    await assert.rejects(
      retireMac(rig.d, YES),
      (e) => e instanceof RetireRefusedError && /outside your home/.test(e.message),
    );
    assert.ok(fs.existsSync(path.join(outside, 'state.db')));
    assert.ok(!rig.calls.some((c) => WRITING.test(c)));
    assert.ok(!fs.existsSync(statePath()));
  });

  it('refuses a POC folder that links out of the home folder', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-outside-'));
    fs.writeFileSync(path.join(outside, 'state.db'), 'x');
    const rig = ready();
    const link = path.join(rig.home, 'poc-link');
    fs.symlinkSync(outside, link);
    for (const label of PLIST_LABELS) rig.writePlist(label, link);
    await assert.rejects(retireMac(rig.d, YES), /outside your home/);
    assert.ok(fs.existsSync(path.join(outside, 'state.db')));
  });

  it('refuses a folder with no state.db', async () => {
    const rig = ready();
    fs.rmSync(path.join(rig.pocHome, 'state.db'));
    await assert.rejects(retireMac(rig.d, YES), /holds no state\.db/);
    assert.ok(fs.existsSync(path.join(rig.pocHome, 'config.json')));
  });

  it('refuses when Claude Code was not found', async () => {
    const rig = ready();
    rig.d.service = () => rig.sys.deps({ run: rig.d.run, claudeBin: null });
    await assert.rejects(retireMac(rig.d, YES), /Claude Code was not found/);
  });
});

describe('retireMac and the Shortcut token', () => {
  afterEach(restoreRoot);

  it('refuses when the token is not in the Keychain, and changes nothing', async () => {
    const rig = ready();
    rig.d.tokens = { read: () => Promise.reject(new Error('missing')) };
    await assert.rejects(
      retireMac(rig.d, YES),
      (e) => e instanceof RetireRefusedError && /friday token setup shortcut/.test(e.message),
    );
    assert.ok(fs.existsSync(path.join(rig.pocHome, 'shortcut-token')));
    assert.ok(!rig.calls.some((c) => WRITING.test(c)));
  });

  it('continues with --drop-shortcut-token and never asks the Keychain', async () => {
    const rig = ready();
    rig.d.tokens = { read: () => Promise.reject(new Error('missing')) };
    await retireMac(rig.d, { yes: true, dropShortcutToken: true });
    assert.ok(!fs.existsSync(rig.pocHome));
  });

  it('only asks whether a v1 token exists, and never reads, copies or prints the POC token file', async () => {
    const rig = ready();
    await retireMac(rig.d, YES);
    assert.deepEqual(rig.tokenReads, ['shortcut']);
    const archive = path.join(appSupportDir(), 'poc-archive', '202612151200');
    assert.ok(!fs.existsSync(path.join(archive, 'shortcut-token')));
    const everything = [...rig.out, ...rig.calls].join('\n');
    assert.ok(!everything.includes(TOKEN_TEXT));
    const files = snapshotFiles(appSupportDir());
    for (const f of files) assert.ok(!fs.readFileSync(f, 'utf8').includes(TOKEN_TEXT), f);
  });

  it('does not ask the Keychain when the POC has no token file', async () => {
    const rig = ready();
    fs.rmSync(path.join(rig.pocHome, 'shortcut-token'));
    await retireMac(rig.d, YES);
    assert.deepEqual(rig.tokenReads, []);
  });
});

function snapshotFiles(root: string): string[] {
  return snapshot(root).filter((p) => fs.statSync(p).isFile());
}

describe('retireMac state folder, SwiftBar and plugin edge cases', () => {
  afterEach(restoreRoot);

  it('archives state.db with its wal, config.json and logs, mode 0700, and removes the folder', async () => {
    const rig = ready();
    await retireMac(rig.d, YES);
    const archive = path.join(appSupportDir(), 'poc-archive', '202612151200');
    for (const name of ['state.db', 'state.db-wal', 'config.json', path.join('logs', 'run.log')]) {
      assert.ok(fs.existsSync(path.join(archive, name)), name);
    }
    assert.ok(!fs.existsSync(path.join(archive, 'state.db-shm')));
    assert.ok(!fs.existsSync(path.join(archive, 'locks')));
    assert.equal(fs.statSync(archive).mode & 0o777, 0o700);
    assert.ok(!fs.existsSync(rig.pocHome));
  });

  it('keeps the POC folder when archiving fails', async () => {
    const rig = ready();
    fs.writeFileSync(path.join(appSupportDir(), 'poc-archive'), 'a file where the folder belongs');
    await assert.rejects(retireMac(rig.d, YES));
    assert.ok(fs.existsSync(path.join(rig.pocHome, 'state.db')));
    assert.ok(fs.existsSync(path.join(rig.pocHome, 'shortcut-token')));
  });

  it('removes the Friday link, unsets PluginDirectory and quits SwiftBar when the folder holds only that link', async () => {
    const rig = ready();
    await retireMac(rig.d, YES);
    assert.ok(rig.calls.includes('defaults delete com.ameba.SwiftBar PluginDirectory'));
    assert.ok(rig.calls.includes('/usr/bin/pkill -x SwiftBar'));
    assert.ok(fs.existsSync(rig.poc.pocBin));
  });

  it('removes only the Friday link when the SwiftBar folder holds another plugin', async () => {
    const rig = ready({ otherSwiftbarFile: true });
    await retireMac(rig.d, YES);
    assert.ok(!rig.calls.some((c) => c.startsWith('defaults delete') || c.includes('pkill')));
  });

  it('does not unset PluginDirectory when SwiftBar points outside the POC folder', async () => {
    const rig = ready();
    const own = path.join(rig.home, 'my-swiftbar');
    fs.mkdirSync(own);
    fs.symlinkSync(path.join(rig.poc.pocDir, 'inbox', 'friday.1m.sh'), path.join(own, 'friday.1m.sh'));
    rig.sys.swiftbarDir = own;
    await retireMac(rig.d, YES);
    assert.ok(!fs.existsSync(path.join(own, 'friday.1m.sh')));
    assert.ok(!rig.calls.some((c) => c.startsWith('defaults delete') || c.includes('pkill')));
  });

  it('does not remove the marketplace when it lists another plugin', async () => {
    const rig = ready({ secondMarketplacePlugin: true });
    await retireMac(rig.d, YES);
    assert.ok(rig.calls.some((c) => c.includes('plugin uninstall')));
    assert.ok(!rig.calls.some((c) => c.includes('marketplace remove')));
  });

  it('does not uninstall a plugin that is not installed', async () => {
    const rig = ready({ noPlugin: true });
    await retireMac(rig.d, YES);
    assert.ok(!rig.calls.some((c) => c.includes('plugin uninstall')));
    assert.ok(rig.calls.some((c) => c.includes('marketplace remove')));
  });

  it('accepts an "is not installed" answer from claude and goes on', async () => {
    const rig = ready();
    rig.claudeCode = 1;
    rig.claudeText = 'Plugin friday@mike-maps is not installed';
    await retireMac(rig.d, YES);
    assert.ok(!fs.existsSync(rig.pocHome));
  });

  it('stops on any other claude failure and leaves the state folder', async () => {
    const rig = ready();
    rig.claudeCode = 2;
    rig.claudeText = 'boom';
    await assert.rejects(retireMac(rig.d, YES), /exited 2: boom/);
    assert.ok(fs.existsSync(rig.pocHome));
    assert.equal((await loadState())?.steps.mac, undefined);
  });

  it('is safe to run again after it finished', async () => {
    const rig = ready();
    await retireMac(rig.d, YES);
    const inv = await retireMac(rig.d, YES);
    assert.equal(inv.pocHome, null);
    assert.equal(inv.plists.length, 0);
    assert.ok(fs.existsSync(path.join(appSupportDir(), 'poc-archive', '202612151200', 'state.db')));
  });
});

describe('retireMac worktrees', () => {
  afterEach(restoreRoot);

  it("removes only worktrees under the POC folder from the listed clones, never Mike's", async () => {
    const rig = ready();
    const stranger = path.join(rig.home, 'metarouter', 'unlisted');
    rig.worktrees.set(stranger, [stranger, path.join(rig.pocHome, 'worktrees', 'x', 'y')]);
    await retireMac(rig.d, YES);
    const removed = rig.calls.filter((c) => c.includes('worktree remove'));
    assert.deepEqual(removed.sort(), [
      `git -C ${rig.clones.ion} worktree remove --force ${path.join(rig.pocHome, 'worktrees', 'ion', 'a')}`,
      `git -C ${rig.clones.ion} worktree remove --force ${path.join(rig.pocHome, 'worktrees', 'ion', 'b')}`,
    ]);
    assert.ok(!rig.calls.some((c) => c.includes(stranger)));
    assert.ok(rig.worktrees.get(rig.clones.ion)?.includes(rig.mikeWorktree));
    assert.ok(rig.worktrees.get(rig.clones.ion)?.includes(rig.clones.ion));
    assert.ok(!rig.calls.some((c) => c.includes(rig.mikeWorktree)));
  });

  it('stops when git cannot remove a worktree, keeping the state folder', async () => {
    const rig = ready();
    const orig = rig.d.run;
    rig.d.run = (cmd, args, o) =>
      cmd === 'git' && args.includes('remove')
        ? Promise.resolve({
            code: 128,
            signal: null,
            stdout: '',
            stderr: 'locked',
            timedOut: false,
            aborted: false,
            overflowed: false,
          })
        : orig(cmd, args, o);
    await assert.rejects(retireMac(rig.d, YES), /worktree remove .* exited 128: locked/);
    assert.ok(fs.existsSync(rig.pocHome));
  });
});
