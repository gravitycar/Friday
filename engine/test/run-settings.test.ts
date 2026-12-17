import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runCommand } from '../src/exec.js';
import { restoreRoot, tempRoot } from './support/temp-root.js';
import type { GuardConfig } from '../src/guard/merge-guard.js';
import {
  CommandLineError,
  GuardSourceMissingError,
  RunSettingsInputError,
  RunSettingsInvalidError,
  GUARD_DEADLINE_SECONDS,
  GUARD_HOOK_TIMEOUT_SECONDS,
  renderRunFiles,
  validateRunFiles,
  wrapperScript,
  writeRunSettings,
  type RunPermissionInput,
} from '../src/permissions/index.js';

afterEach(restoreRoot);

function input(root: string, over: Partial<RunPermissionInput> = {}): RunPermissionInput {
  const work = path.join(root, 'work');
  fs.mkdirSync(work, { recursive: true });
  return {
    profile: 'mac-reader',
    workDir: work,
    readRoots: [],
    commandLines: [['python3', '/skills/x/run.py', '--mr', '{{mr_iid}}']],
    values: { mr_iid: '5' },
    home: '/Users/tester',
    defaultBranch: 'master',
    ...over,
  };
}

test('writes four read-only files that validate, and the wrapper denies a merge', async () => {
  const root = tempRoot();
  const dir = path.join(root, 'run');
  const written = await writeRunSettings(input(root), dir);
  assert.deepEqual(fs.readdirSync(dir).sort(), [
    'guard-config.json',
    'merge-guard.mjs',
    'merge-guard.sh',
    'settings.json',
  ]);
  const s = JSON.parse(fs.readFileSync(written.settingsPath, 'utf8')) as {
    permissions: { defaultMode: string; disableBypassPermissionsMode: string; deny: string[]; allow: string[] };
  };
  assert.equal(s.permissions.defaultMode, 'dontAsk');
  assert.equal(s.permissions.disableBypassPermissionsMode, 'disable');
  assert.ok(s.permissions.deny.includes('Bash(git push *)'));
  assert.ok(s.permissions.allow.includes('Bash(python3 /skills/x/run.py --mr 5)'));
  assert.ok(!s.permissions.deny.includes('Bash(python3 *)'));
  const r = await runCommand('/bin/sh', [path.join(dir, 'merge-guard.sh')], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git push origin main' }, cwd: root }),
  });
  assert.match(r.stdout, /"permissionDecision":"deny"/);
});

test('a tampered guard copy fails validation and a bad node path blocks', async () => {
  const root = tempRoot();
  const dir = path.join(root, 'run');
  await writeRunSettings(input(root), dir);
  const expected = renderRunFiles(input(root), dir);
  fs.chmodSync(path.join(dir, 'merge-guard.mjs'), 0o644);
  fs.appendFileSync(path.join(dir, 'merge-guard.mjs'), ' ');
  await assert.rejects(validateRunFiles(dir, expected), RunSettingsInvalidError);
  const broken = renderRunFiles(input(root), dir, { nodePath: '/nonexistent/node' });
  fs.writeFileSync(path.join(root, 'broken.sh'), broken.files['merge-guard.sh']);
  const r = await runCommand('/bin/sh', [path.join(root, 'broken.sh')], { input: '{}' });
  assert.equal(r.code, 2);
});

test('refuses a non-empty folder, a root over a secret and a path with a space', async () => {
  const root = tempRoot();
  const dir = path.join(root, 'run');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'x'), '');
  await assert.rejects(writeRunSettings(input(root), dir), RunSettingsInputError);
  assert.throws(
    () => renderRunFiles(input(root, { readRoots: ['/Users/tester/.ssh/x'] }), path.join(root, 'r2')),
    RunSettingsInputError,
  );
  assert.throws(
    () => renderRunFiles(input(root, { readRoots: ['/a b/c'] }), path.join(root, 'r3')),
    RunSettingsInputError,
  );
});

const MERGE_LINE = ['glab', 'mr', 'merge', '3'].join(' ');

test('settings.json has the exact keys, the hook points into the run folder and the matcher follows the profile', async () => {
  for (const [profile, matcher] of [
    ['mac-reader', 'Bash|Read|Grep|Glob'],
    ['bartleby-builder', 'Bash'],
  ] as const) {
    const root = tempRoot();
    const dir = path.join(root, 'run');
    const written = await writeRunSettings(input(root, { profile }), dir);
    const s = JSON.parse(fs.readFileSync(written.settingsPath, 'utf8')) as Record<string, unknown>;
    assert.deepEqual(Object.keys(s).sort(), [
      'crossSessionInbound',
      'disableAllHooks',
      'enableAllProjectMcpServers',
      'hooks',
      'permissions',
    ]);
    assert.deepEqual(Object.keys(s['permissions'] as object).sort(), [
      'additionalDirectories',
      'allow',
      'defaultMode',
      'deny',
      'disableBypassPermissionsMode',
    ]);
    assert.equal(s['disableAllHooks'], false);
    assert.equal(s['enableAllProjectMcpServers'], false);
    assert.deepEqual(s['hooks'], {
      PreToolUse: [{ matcher, hooks: [{ type: 'command', command: `/bin/sh '${dir}/merge-guard.sh'`, timeout: 30 }] }],
    });
  }
});

test('files are read-only, the folder is private, and the guard copy equals the compiled guard', async () => {
  const root = tempRoot();
  const dir = path.join(root, 'run');
  await writeRunSettings(input(root), dir);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  for (const f of fs.readdirSync(dir))
    assert.equal(fs.statSync(path.join(dir, f)).mode & 0o777, f.endsWith('.sh') ? 0o555 : 0o444, f);
  const compiled = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'guard', 'merge-guard.js'), 'utf8');
  assert.equal(fs.readFileSync(path.join(dir, 'merge-guard.mjs'), 'utf8'), compiled);
  const sh = fs.readFileSync(path.join(dir, 'merge-guard.sh'), 'utf8');
  assert.ok(sh.includes(`'${process.execPath}' "$HERE/merge-guard.mjs" "$HERE/guard-config.json"`));
});

test('nothing is written outside the run folder', async () => {
  const root = tempRoot();
  const inp = input(root);
  const before = fs.readdirSync(root);
  await writeRunSettings(inp, path.join(root, 'run'));
  assert.deepEqual(fs.readdirSync(root).sort(), [...before, 'run'].sort());
});

test('wrapper turns a failing guard into exit 2 and a missing config into exit 2', async () => {
  const root = tempRoot();
  const dir = path.join(root, 'run');
  await writeRunSettings(input(root), dir);
  const r = await runCommand('/bin/sh', [path.join(dir, 'merge-guard.sh')], { input: 'not json' });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /blocked/);
  const ok = await runCommand('/bin/sh', [path.join(dir, 'merge-guard.sh')], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git log' }, cwd: path.join(root, 'work') }),
  });
  assert.deepEqual([ok.code, ok.stdout], [0, '{}\n']);
  const denied = await runCommand('/bin/sh', [path.join(dir, 'merge-guard.sh')], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: MERGE_LINE } }),
  });
  assert.match(denied.stdout, /"permissionDecision":"deny"/);
});

test('validateRunFiles collects every problem', async () => {
  const root = tempRoot();
  const dir = path.join(root, 'run');
  await writeRunSettings(input(root), dir);
  const expected = renderRunFiles(input(root), dir);
  for (const f of ['settings.json', 'guard-config.json', 'merge-guard.sh']) fs.chmodSync(path.join(dir, f), 0o644);
  const s = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')) as {
    permissions: { defaultMode: string; disableBypassPermissionsMode?: string; allow: string[] };
  };
  s.permissions.defaultMode = 'acceptEdits';
  delete s.permissions.disableBypassPermissionsMode;
  s.permissions.allow.push('Bash', 'Bash(curl --foo)');
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(s));
  fs.writeFileSync(path.join(dir, 'guard-config.json'), '{}');
  fs.writeFileSync(path.join(dir, 'merge-guard.sh'), '#!/bin/sh\n\'/nonexistent/node\' "$HERE/merge-guard.mjs"\n');
  await assert.rejects(validateRunFiles(dir, expected), (e: unknown) => {
    assert.ok(e instanceof RunSettingsInvalidError);
    const all = e.problems.join('\n');
    for (const needle of [
      'defaultMode is not dontAsk',
      'disableBypassPermissionsMode',
      'Bash is not limited',
      'command-line flag',
      'settings.json differs',
      'guard-config.json differs',
      'merge-guard.sh differs',
      'not executable',
    ])
      assert.ok(all.includes(needle), `${needle} not in ${all}`);
    return true;
  });
});

test('validateRunFiles names the hash, and reports a missing file and bad JSON', async () => {
  const root = tempRoot();
  const dir = path.join(root, 'run');
  await writeRunSettings(input(root), dir);
  const expected = renderRunFiles(input(root), dir);
  fs.chmodSync(path.join(dir, 'merge-guard.mjs'), 0o644);
  fs.appendFileSync(path.join(dir, 'merge-guard.mjs'), 'x');
  await assert.rejects(validateRunFiles(dir, expected), /merge-guard\.mjs hash [0-9a-f]{64}/);
  fs.chmodSync(path.join(dir, 'settings.json'), 0o644);
  fs.writeFileSync(path.join(dir, 'settings.json'), '{nope');
  await assert.rejects(validateRunFiles(dir, expected), /does not parse/);
  fs.rmSync(path.join(dir, 'settings.json'));
  await assert.rejects(validateRunFiles(dir, expected), /settings\.json could not be read/);
});

test('a run folder with a quote or a relative path, a relative node path and a missing guard are refused', () => {
  const root = tempRoot();
  assert.throws(() => renderRunFiles(input(root), path.join(root, "a'b")), RunSettingsInputError);
  assert.throws(() => renderRunFiles(input(root), 'relative/run'), RunSettingsInputError);
  assert.throws(() => renderRunFiles(input(root), path.join(root, 'r'), { nodePath: 'node' }), RunSettingsInputError);
  assert.throws(
    () => renderRunFiles(input(root), path.join(root, 'r'), { guardSource: path.join(root, 'none.js') }),
    GuardSourceMissingError,
  );
});

test('a bad command-line value writes nothing', async () => {
  const root = tempRoot();
  const dir = path.join(root, 'run');
  await assert.rejects(writeRunSettings(input(root, { values: { mr_iid: '5 6' } }), dir), CommandLineError);
  assert.equal(fs.existsSync(dir), false);
});

test('the guard config carries realpaths, the exact lines and the repo default branch', () => {
  const root = tempRoot();
  const files = renderRunFiles(input(root, { defaultBranch: 'trunk' }), path.join(root, 'r'));
  const cfg = JSON.parse(files.files['guard-config.json']) as GuardConfig;
  assert.equal(cfg.version, 1);
  assert.equal(cfg.profile, 'mac-reader');
  assert.equal(cfg.workDir, fs.realpathSync(path.join(root, 'work')));
  assert.deepEqual(cfg.readRoots, [cfg.workDir]);
  assert.deepEqual(cfg.exactCommands, ['python3 /skills/x/run.py --mr 5']);
  assert.deepEqual(cfg.defaultBranches, ['master', 'main', 'develop', 'trunk']);
});

test('wrapper blocks when the guard prints nothing', async () => {
  const root = tempRoot();
  const dir = path.join(root, 'run');
  await writeRunSettings(input(root), dir);
  fs.chmodSync(path.join(dir, 'merge-guard.mjs'), 0o644);
  fs.writeFileSync(path.join(dir, 'merge-guard.mjs'), '');
  const r = await runCommand('/bin/sh', [path.join(dir, 'merge-guard.sh')], { input: '{}' });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /blocked/);
});

test('a read root that is a symlink into a denied path is refused', () => {
  const root = tempRoot();
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
  const link = path.join(root, 'snapshot');
  fs.symlinkSync(path.join(home, '.ssh'), link);
  assert.throws(
    () => renderRunFiles(input(root, { home, readRoots: [link] }), path.join(root, 'r4')),
    RunSettingsInputError,
  );
});

test('validates files read from a local stage against the path they will run from', async () => {
  const root = tempRoot();
  const runFrom = '/srv/quickwin/runs/tk_a-20261215120000-abcd/settings';
  const rendered = renderRunFiles(
    {
      profile: 'bartleby-builder',
      workDir: '/srv/quickwin/work/tk_a',
      readRoots: ['/srv/quickwin/runs/tk_a-20261215120000-abcd/job'],
      commandLines: [],
      values: {},
      home: '/home/quickwin',
      defaultBranch: 'master',
    },
    runFrom,
    { nodePath: '/srv/quickwin/toolchains/node-22.23.4/bin/node' },
  );
  const stage = path.join(root, 'stage', 'settings');
  fs.mkdirSync(stage, { recursive: true });
  for (const [name, text] of Object.entries(rendered.files)) fs.writeFileSync(path.join(stage, name), text);
  const only = (p: string): boolean => p === '/srv/quickwin/toolchains/node-22.23.4/bin/node';
  await validateRunFiles(runFrom, rendered, { readDir: stage, isExecutable: only });
  await assert.rejects(
    validateRunFiles(runFrom, rendered, { readDir: stage, isExecutable: () => false }),
    (e: unknown) => e instanceof RunSettingsInvalidError && e.problems.some((p) => /is not executable/.test(p)),
  );
  await assert.rejects(validateRunFiles(runFrom, rendered, { isExecutable: only }), RunSettingsInvalidError);
  fs.appendFileSync(path.join(stage, 'guard-config.json'), ' ');
  await assert.rejects(
    validateRunFiles(runFrom, rendered, { readDir: stage, isExecutable: only }),
    (e: unknown) =>
      e instanceof RunSettingsInvalidError && e.problems.some((p) => /guard-config\.json differs/.test(p)),
  );
});

test('a real run writes a guard config with no pass-through; only an explicit probe option adds one', () => {
  const root = tempRoot();
  const real = renderRunFiles(input(root), path.join(root, 'r'));
  const realCfg = JSON.parse(real.files['guard-config.json']) as Record<string, unknown>;
  assert.equal('probePassThrough' in realCfg, false);
  assert.deepEqual(Object.keys(realCfg).sort(), [
    'defaultBranches',
    'exactCommands',
    'profile',
    'readRoots',
    'version',
    'workDir',
  ]);
  const same = renderRunFiles(input(root), path.join(root, 'r'), { probePassThrough: [] });
  assert.equal(same.files['guard-config.json'], real.files['guard-config.json']);
  const probe = renderRunFiles(input(root), path.join(root, 'r'), {
    probePassThrough: [{ tool: 'Bash', value: 'node -e 1' }],
  });
  const probeCfg = JSON.parse(probe.files['guard-config.json']) as GuardConfig;
  assert.deepEqual(probeCfg.probePassThrough, [{ tool: 'Bash', value: 'node -e 1' }]);
  assert.equal(probe.files['settings.json'], real.files['settings.json']);
});

test('the probe run settings hold the exact env script rule and keep sh out of deny', () => {
  const root = tempRoot();
  const snap = '/Users/tester/Library/Friday/probes/snapshots/tk_x-20261216001722-f2cb';
  const files = renderRunFiles(
    input(root, {
      commandLines: [['/bin/sh', '{{job_dir}}/playbooks/env-keys.sh']],
      values: { job_dir: snap },
      readRoots: [snap],
    }),
    path.join(root, 'r'),
  );
  const exact = `/bin/sh ${snap}/playbooks/env-keys.sh`;
  assert.deepEqual(files.exactLines, [exact]);
  const s = JSON.parse(files.files['settings.json']) as { permissions: { allow: string[]; deny: string[] } };
  assert.ok(s.permissions.allow.includes(`Bash(${exact})`));
  assert.ok(!s.permissions.deny.includes('Bash(sh)'));
  assert.ok(!s.permissions.deny.includes('Bash(sh *)'));
  assert.ok(s.permissions.deny.includes('Bash(bash *)'));
  const cfg = JSON.parse(files.files['guard-config.json']) as GuardConfig;
  assert.deepEqual(cfg.exactCommands, [exact]);
});

test('every run refuses cross-session messaging in both profiles', async () => {
  for (const profile of ['mac-reader', 'bartleby-builder'] as const) {
    const root = tempRoot();
    const dir = path.join(root, 'run');
    const written = await writeRunSettings(input(root, { profile, commandLines: [], values: {} }), dir);
    const s = JSON.parse(fs.readFileSync(written.settingsPath, 'utf8')) as {
      crossSessionInbound: string;
      permissions: { deny: string[] };
    };
    assert.equal(s.crossSessionInbound, 'refuse', profile);
    assert.ok(s.permissions.deny.includes('SendMessage'), profile);
    assert.ok(s.permissions.deny.includes('ListAgents'), profile);
  }
});

function stubWrapper(root: string, nodeBody: string, deadline: number): string {
  const node = path.join(root, 'stub-node');
  fs.writeFileSync(node, `#!/bin/sh\n${nodeBody}\n`, { mode: 0o755 });
  const file = path.join(root, 'wrapper.sh');
  fs.writeFileSync(file, wrapperScript(node, deadline), { mode: 0o755 });
  return file;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('the guard deadline is below the hook timeout', () => {
  assert.ok(GUARD_DEADLINE_SECONDS < GUARD_HOOK_TIMEOUT_SECONDS);
  const dir = path.join(tempRoot(), 'run');
  const settings = JSON.parse(renderRunFiles(input(path.dirname(dir)), dir).files['settings.json']) as {
    hooks: { PreToolUse: { hooks: { timeout: number }[] }[] };
  };
  assert.equal(settings.hooks.PreToolUse[0]?.hooks[0]?.timeout, GUARD_HOOK_TIMEOUT_SECONDS);
  assert.ok(wrapperScript('/n').includes(`-lt ${GUARD_DEADLINE_SECONDS} ]`));
});

test('wrapper prints a quick answer from the guard and feeds it the hook input', async () => {
  const root = tempRoot();
  const file = stubWrapper(root, 'cat', 5);
  const r = await runCommand('/bin/sh', [file], { input: '{"tool_name":"Bash"}' });
  assert.deepEqual([r.code, r.stdout], [0, '{"tool_name":"Bash"}\n']);
  assert.deepEqual(
    fs.readdirSync(process.env['TMPDIR'] ?? '/tmp').filter((f) => f.startsWith('friday-guard.')),
    [],
  );
});

test('wrapper blocks and ends a guard that outlives the deadline', async () => {
  const root = tempRoot();
  const pidFile = path.join(root, 'pid');
  const file = stubWrapper(root, `echo $$ > '${pidFile}'\nexec sleep 30`, 3);
  const r = await runCommand('/bin/sh', [file], { input: '{}' });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /did not answer in time/);
  assert.equal(alive(Number(fs.readFileSync(pidFile, 'utf8'))), false);
});

test('wrapper kills a guard that ignores the terminate signal', async () => {
  const root = tempRoot();
  const pidFile = path.join(root, 'pid');
  const file = stubWrapper(root, `trap '' TERM\necho $$ > '${pidFile}'\nwhile :; do sleep 1; done`, 3);
  const r = await runCommand('/bin/sh', [file], { input: '{}' });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /did not answer in time/);
  assert.equal(alive(Number(fs.readFileSync(pidFile, 'utf8'))), false);
});

test('wrapper blocks when the guard exits non-zero or prints nothing', async () => {
  const root = tempRoot();
  const failing = await runCommand('/bin/sh', [stubWrapper(root, 'echo partial; exit 3', 5)], { input: '{}' });
  assert.equal(failing.code, 2);
  assert.match(failing.stderr, /could not run/);
  assert.equal(failing.stdout, '');
  const silent = await runCommand('/bin/sh', [stubWrapper(root, 'exit 0', 5)], { input: '{}' });
  assert.equal(silent.code, 2);
  assert.match(silent.stderr, /could not run/);
});

test('wrapper parses under sh and dash', async () => {
  const file = path.join(tempRoot(), 'w.sh');
  fs.writeFileSync(file, wrapperScript('/usr/bin/node'));
  assert.equal((await runCommand('/bin/sh', ['-n', file])).code, 0);
  if (fs.existsSync('/bin/dash')) assert.equal((await runCommand('/bin/dash', ['-n', file])).code, 0);
});
