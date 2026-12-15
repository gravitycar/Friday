import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { runCommand } from '../src/exec.js';
import { loadState, saveState } from '../scripts/retire-poc/deps.js';
import { cleanMapsCheckout, finishRetirement } from '../scripts/retire-poc/finish.js';
import { retireMac, RetireRefusedError } from '../scripts/retire-poc/retire-mac.js';
import { run } from '../scripts/retire-poc/cli.js';
import { initMapsRepo, makeRig, mergeRemoval, writeReport, type RetireRig } from './support/retire-rig.js';
import { restoreRoot } from './support/temp-root.js';

const YES = { yes: true, dropShortcutToken: false };

async function afterMac(opts: { merged: 'none' | 'origin' | 'pulled' } = { merged: 'pulled' }): Promise<RetireRig> {
  const rig = makeRig();
  writeReport('ready', '- [x] done');
  const { origin } = await initMapsRepo(rig);
  await retireMac(rig.d, YES);
  if (opts.merged !== 'none') await mergeRemoval(rig, origin, opts.merged === 'pulled');
  rig.calls.length = 0;
  rig.out.length = 0;
  return rig;
}

const installCalls = (rig: RetireRig): string[] => rig.calls.filter((c) => /^\/bin\/launchctl|^\/fake\/claude/.test(c));

describe('finishRetirement refusals', () => {
  afterEach(restoreRoot);

  it('refuses before the mac step has run', async () => {
    const rig = makeRig();
    await assert.rejects(
      finishRetirement(rig.d, { yes: true }),
      (e) => e instanceof RetireRefusedError && /mac step first/.test(e.message),
    );
    assert.deepEqual(rig.calls, []);
  });

  it('refuses when the state exists but the mac step is not marked done', async () => {
    const rig = makeRig();
    await saveState({ version: 1, stamp: 's', pocHome: rig.pocHome, mapsRoot: rig.mapsRoot, clones: [], steps: {} });
    await assert.rejects(finishRetirement(rig.d, { yes: true }), RetireRefusedError);
  });

  it('refuses while origin/main still has plugins/friday, and installs nothing', async () => {
    const rig = await afterMac({ merged: 'none' });
    const treeBefore = fs.existsSync(path.join(rig.mapsRoot, 'plugins', 'friday', 'bin', 'friday'));
    await assert.rejects(
      finishRetirement(rig.d, { yes: true }),
      (e) => e instanceof RetireRefusedError && /not merged yet/.test(e.message),
    );
    assert.equal(fs.existsSync(path.join(rig.mapsRoot, 'plugins', 'friday', 'bin', 'friday')), treeBefore);
    assert.deepEqual(installCalls(rig), []);
    assert.equal((await loadState())?.steps.finish, undefined);
  });

  it('refuses when the removal is merged on origin but the checkout still tracks the POC files', async () => {
    const rig = await afterMac({ merged: 'origin' });
    await assert.rejects(
      finishRetirement(rig.d, { yes: true }),
      (e) => e instanceof RetireRefusedError && e.message.includes(`Check out and pull main in ${rig.mapsRoot}`),
    );
    assert.ok(fs.existsSync(path.join(rig.mapsRoot, 'plugins', 'friday', 'bin', 'friday')));
    assert.deepEqual(installCalls(rig), []);
  });

  it('fails when git fetch fails', async () => {
    const rig = await afterMac();
    const orig = rig.d.run;
    rig.d.run = (cmd, args, o) =>
      cmd === 'git' && args.includes('fetch')
        ? Promise.resolve({
            code: 128,
            signal: null,
            stdout: '',
            stderr: 'no route',
            timedOut: false,
            aborted: false,
            overflowed: false,
          })
        : orig(cmd, args, o);
    await assert.rejects(finishRetirement(rig.d, { yes: true }), /fetch origin exited 128: no route/);
    assert.deepEqual(installCalls(rig), []);
  });
});

describe('cleanMapsCheckout', () => {
  afterEach(restoreRoot);

  it('refuses tracked POC files', async () => {
    const rig = makeRig();
    await initMapsRepo(rig);
    await assert.rejects(cleanMapsCheckout(rig.d, rig.mapsRoot, { yes: true }), RetireRefusedError);
    assert.ok(fs.existsSync(path.join(rig.mapsRoot, 'plugins', 'friday', 'bin', 'friday')));
  });

  it('lists and removes a leftover folder that holds only ignored dist/', async () => {
    const rig = await afterMac();
    assert.ok(fs.existsSync(path.join(rig.mapsRoot, 'plugins', 'friday', 'dist')));
    const entries = await cleanMapsCheckout(rig.d, rig.mapsRoot, { yes: true });
    assert.deepEqual(entries, ['!! plugins/friday/']);
    assert.ok(rig.out.includes('  !! plugins/friday/'));
    assert.ok(!fs.existsSync(path.join(rig.mapsRoot, 'plugins', 'friday')));
    assert.ok(fs.existsSync(path.join(rig.mapsRoot, 'package.json')));
  });

  it('allows untracked files, but only lists them without --yes', async () => {
    const rig = await afterMac();
    fs.writeFileSync(path.join(rig.mapsRoot, 'plugins', 'friday', 'scratch.txt'), 'x');
    const entries = await cleanMapsCheckout(rig.d, rig.mapsRoot, { yes: false });
    assert.ok(entries.some((l) => l.startsWith('?? ')));
    assert.ok(fs.existsSync(path.join(rig.mapsRoot, 'plugins', 'friday', 'dist')));
    await cleanMapsCheckout(rig.d, rig.mapsRoot, { yes: true });
    assert.ok(!fs.existsSync(path.join(rig.mapsRoot, 'plugins', 'friday')));
  });

  it('refuses a modified or staged entry under the folder', async () => {
    const rig = await afterMac();
    const target = path.join(rig.mapsRoot, 'plugins', 'friday');
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'staged.txt'), 'x');
    await runCommand('git', ['-C', rig.mapsRoot, 'add', '-f', 'plugins/friday/staged.txt'], {
      env: { PATH: process.env['PATH'], HOME: rig.home, GIT_CONFIG_GLOBAL: '/dev/null' },
    });
    await assert.rejects(cleanMapsCheckout(rig.d, rig.mapsRoot, { yes: true }), RetireRefusedError);
    assert.ok(fs.existsSync(path.join(target, 'staged.txt')));
  });

  it('refuses when plugins/friday is a symlink, not a plain folder', async () => {
    const rig = await afterMac();
    fs.rmSync(path.join(rig.mapsRoot, 'plugins', 'friday'), { recursive: true });
    const outside = path.join(rig.home, 'precious');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'keep'), 'x');
    fs.symlinkSync(outside, path.join(rig.mapsRoot, 'plugins', 'friday'));
    await assert.rejects(cleanMapsCheckout(rig.d, rig.mapsRoot, { yes: true }), /not a plain folder/);
    assert.ok(fs.existsSync(path.join(outside, 'keep')));
  });

  it('returns nothing when the folder is already gone', async () => {
    const rig = await afterMac();
    fs.rmSync(path.join(rig.mapsRoot, 'plugins'), { recursive: true });
    assert.deepEqual(await cleanMapsCheckout(rig.d, rig.mapsRoot, { yes: true }), []);
  });
});

describe('finishRetirement after the merge', () => {
  afterEach(restoreRoot);

  it('without --yes changes nothing and reinstalls nothing', async () => {
    const rig = await afterMac();
    const results = await finishRetirement(rig.d, { yes: false });
    assert.deepEqual(results, []);
    assert.ok(fs.existsSync(path.join(rig.mapsRoot, 'plugins', 'friday', 'dist')));
    assert.deepEqual(installCalls(rig), []);
    assert.ok(rig.out.some((l) => /Would remove 1 leftover entries/.test(l)));
    assert.equal((await loadState())?.steps.finish, undefined);
  });

  it('with --yes cleans the checkout, then reinstalls the friday command, then checks', async () => {
    const rig = await afterMac();
    const command = path.join(rig.home, '.local', 'bin', 'friday');

    const results = await finishRetirement(rig.d, { yes: true });
    assert.ok(!fs.existsSync(path.join(rig.mapsRoot, 'plugins', 'friday')));
    assert.ok(fs.lstatSync(command).isFile());
    const text = fs.readFileSync(command, 'utf8');
    assert.ok(!/^POC=/m.test(text));
    assert.ok(!text.includes('plugins/friday'));
    assert.ok(rig.calls.some((c) => c.startsWith('/bin/launchctl bootstrap')));
    assert.ok(rig.out.some((l) => l.startsWith('Reinstalled the friday command at ')));
    assert.equal((await loadState())?.steps.finish, '2026-12-15T12:00:00.000Z');
    assert.deepEqual(
      results.map((r) => r.id),
      [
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
      ],
    );
  });

  it('checks Bartleby only when its step ran', async () => {
    const rig = await afterMac();
    const state = await loadState();
    assert.ok(state);
    const first = await finishRetirement(rig.d, { yes: true });
    assert.deepEqual(
      first.find((r) => r.id === 'bartleby'),
      { id: 'bartleby', pass: false, why: 'not checked' },
    );
    state.steps.mac = state.steps.mac ?? 't';
  });

  it('does not remove anything outside plugins/friday in the MAPS checkout', async () => {
    const rig = await afterMac();
    fs.mkdirSync(path.join(rig.mapsRoot, 'plugins', 'other'), { recursive: true });
    fs.writeFileSync(path.join(rig.mapsRoot, 'plugins', 'other', 'keep.txt'), 'x');
    fs.writeFileSync(path.join(rig.mapsRoot, 'notes.txt'), 'x');
    await finishRetirement(rig.d, { yes: true });
    assert.ok(fs.existsSync(path.join(rig.mapsRoot, 'plugins', 'other', 'keep.txt')));
    assert.ok(fs.existsSync(path.join(rig.mapsRoot, 'notes.txt')));
  });

  it('never runs git in a way that changes the checkout (fetch is the only write)', async () => {
    const rig = await afterMac();
    await finishRetirement(rig.d, { yes: true });
    const mapsGit = rig.calls.filter((c) => c.startsWith(`git -C ${rig.mapsRoot} `));
    for (const c of mapsGit) assert.ok(/ (fetch|ls-tree|ls-files|status) /.test(c) || c.endsWith('fetch origin'), c);
  });
});

describe('finish after a resumed mac step', () => {
  afterEach(restoreRoot);

  it('no longer refuses and every check except the skipped Bartleby one passes', async () => {
    const rig = makeRig();
    writeReport('ready', '- [x] done');
    const { origin } = await initMapsRepo(rig);
    await retireMac(rig.d, YES);
    const state = await loadState();
    assert.ok(state);
    delete state.steps.mac;
    await saveState(state);
    fs.mkdirSync(path.join(rig.pocHome, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(rig.pocHome, 'leftover.txt'), 'left behind');
    await assert.rejects(finishRetirement(rig.d, { yes: true }), /mac step first/);
    await retireMac(rig.d, YES);
    await mergeRemoval(rig, origin, true);
    const results = await finishRetirement(rig.d, { yes: true });
    assert.deepEqual(
      results.filter((r) => !r.pass).map((r) => r.id),
      ['bartleby'],
    );
    assert.ok((await loadState())?.steps.finish);
  });
});

describe('full retirement on a fake home', () => {
  afterEach(restoreRoot);

  it('passes every check except the skipped Bartleby one, and friday no longer reaches the POC', async () => {
    const rig = await afterMac();
    const exit: number[] = [];
    exit.push(await run(['finish', '--yes'], rig.d));
    const lines = rig.out.filter((l) => /^(pass|FAIL) {2}/.test(l));
    const failing = lines.filter((l) => l.startsWith('FAIL'));
    assert.deepEqual(failing, ['FAIL  bartleby: not checked']);
    assert.equal(lines.length, 12);
    assert.equal(exit[0], 1);
    const command = path.join(rig.home, '.local', 'bin', 'friday');
    const text = fs.readFileSync(command, 'utf8');
    assert.ok(!/^POC=/m.test(text));
    assert.ok(!fs.existsSync(rig.pocHome));
    assert.ok(!fs.existsSync(path.join(rig.mapsRoot, 'plugins', 'friday')));
  });
});
