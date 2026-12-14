import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runCommand } from '../src/exec.js';
import { restoreRoot, tempRoot } from './support/temp-root.js';
import type { GuardConfig } from '../src/guard/merge-guard.js';

afterEach(restoreRoot);

const guard = path.join(import.meta.dirname, '..', 'src', 'guard', 'merge-guard.js');
const MERGE = ['glab', 'mr', 'merge', '9'].join(' ');
const APPROVE = ['glab', 'mr', 'appr' + 'ove', '9'].join(' ');
const CLOSE = ['glab', 'mr', 'clo' + 'se', '9'].join(' ');

interface Setup {
  root: string;
  work: string;
  cfgPath: string;
  run: (stdin: string, cfgArg?: string | null) => ReturnType<typeof runCommand>;
}

function setup(over: Partial<GuardConfig> = {}): Setup {
  const root = fs.realpathSync(tempRoot());
  const work = path.join(root, 'work');
  fs.mkdirSync(work);
  fs.writeFileSync(path.join(work, 'a.ts'), 'x');
  fs.writeFileSync(path.join(root, 'secret'), 'x');
  fs.symlinkSync(path.join(root, 'secret'), path.join(work, 'link'));
  const cfg: GuardConfig = {
    version: 1,
    profile: 'mac-reader',
    workDir: work,
    readRoots: [work],
    exactCommands: ['python3 /skills/x/run.py --mr 5'],
    defaultBranches: ['master', 'main', 'develop'],
    ...over,
  };
  const cfgPath = path.join(root, 'cfg.json');
  fs.writeFileSync(cfgPath, JSON.stringify(cfg));
  return {
    root,
    work,
    cfgPath,
    run: (stdin, cfgArg) =>
      runCommand(process.execPath, cfgArg === null ? [guard] : [guard, cfgArg ?? cfgPath], { input: stdin }),
  };
}

const call = (tool_name: string, tool_input: Record<string, unknown>, cwd?: string): string =>
  JSON.stringify({ tool_name, tool_input, cwd });

function reasonOf(stdout: string): string {
  const out = JSON.parse(stdout) as {
    hookSpecificOutput: { hookEventName: string; permissionDecision: string; permissionDecisionReason: string };
  };
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  return out.hookSpecificOutput.permissionDecisionReason;
}

test('merge, approve and close are denied with a reason under both profiles', async () => {
  for (const profile of ['mac-reader', 'bartleby-builder'] as const) {
    const s = setup({ profile });
    for (const [command, word] of [
      [MERGE, /merg/i],
      [APPROVE, /appro/i],
      [CLOSE, /clos/i],
    ] as const) {
      const r = await s.run(call('Bash', { command }, s.work));
      assert.equal(r.code, 0, `${profile}: ${command}`);
      assert.match(reasonOf(r.stdout), word);
    }
  }
});

test('a push is denied with the agent reason, and a force push too', async () => {
  const s = setup({ profile: 'bartleby-builder' });
  for (const command of ['git push origin feat/x', 'git push --force origin feat/x']) {
    const r = await s.run(call('Bash', { command }, s.work));
    assert.equal(r.code, 0);
    assert.match(reasonOf(r.stdout), /never push/);
  }
});

test('a bare push on a default branch is denied using the real current branch', async () => {
  const s = setup({ profile: 'bartleby-builder' });
  const git = (...a: string[]) => runCommand('git', ['-C', s.work, ...a]);
  await git('init', '-q', '-b', 'master');
  const r = await s.run(call('Bash', { command: 'git push' }, s.work));
  assert.equal(r.code, 0);
  assert.ok(reasonOf(r.stdout));
});

test('allowed calls print nothing and exit 0', async () => {
  const b = setup({ profile: 'bartleby-builder' });
  for (const command of ['ls', 'git rebase origin/main', 'git commit --amend --no-edit']) {
    const r = await b.run(call('Bash', { command }, b.work));
    assert.deepEqual([r.code, r.stdout], [0, '{}'], command);
  }
  const m = setup();
  for (const command of ['git log --oneline -5', 'python3 /skills/x/run.py --mr 5']) {
    const r = await m.run(call('Bash', { command }, m.work));
    assert.deepEqual([r.code, r.stdout], [0, '{}'], command);
  }
  const read = await m.run(call('Read', { file_path: path.join(m.work, 'a.ts') }, m.work));
  assert.deepEqual([read.code, read.stdout], [0, '{}']);
  const other = await m.run(call('Edit', { file_path: '/x' }, m.work));
  assert.deepEqual([other.code, other.stdout], [0, '{}']);
});

test('the reader profile denies unlisted commands, outside reads and symlink escapes', async () => {
  const s = setup();
  const cases: [string, Record<string, unknown>][] = [
    ['Bash', { command: 'ls' }],
    ['Bash', { command: 'git diff --no-index /x /y' }],
    ['Bash', { command: 'git log > /tmp/x' }],
    ['Bash', { command: 'git rebase main' }],
    ['Read', { file_path: '/etc/hosts' }],
    ['Read', { file_path: path.join(s.work, 'link') }],
    ['Glob', { pattern: '/Users/*/.ssh/*' }],
    ['Grep', { pattern: 'x', path: s.root }],
  ];
  for (const [tool, input] of cases) {
    const r = await s.run(call(tool, input, s.work));
    assert.equal(r.code, 0, `${tool} ${JSON.stringify(input)}`);
    assert.ok(reasonOf(r.stdout).length > 0);
  }
});

test('malformed input exits 2 with the reason on stderr and nothing on stdout', async () => {
  const s = setup();
  const cases: [string, string][] = [
    ['', 'JSON'],
    ['not json', 'JSON'],
    ['[1]', 'object'],
    ['null', 'object'],
    ['"x"', 'object'],
    ['{"tool_name":"Bash","tool_input":{}}', 'no command'],
    ['{"tool_name":"Bash","tool_input":{"command":5}}', 'no command'],
    ['{"tool_name":"Bash"}', 'no command'],
  ];
  for (const [stdin, text] of cases) {
    const r = await s.run(stdin);
    assert.equal(r.code, 2, JSON.stringify(stdin));
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /merge guard failed/);
    assert.ok(r.stderr.includes(text) || text === 'JSON', `${stdin}: ${r.stderr}`);
  }
});

test('a missing, unreadable or invalid config exits 2', async () => {
  const s = setup();
  const ok = call('Bash', { command: 'ls' }, s.work);
  assert.equal((await s.run(ok, null)).code, 2);
  assert.equal((await s.run(ok, path.join(s.root, 'nope.json'))).code, 2);
  const bad = path.join(s.root, 'bad.json');
  const valid = JSON.parse(fs.readFileSync(s.cfgPath, 'utf8')) as Record<string, unknown>;
  const variants: unknown[] = [
    'not json',
    [],
    { ...valid, extra: 1 },
    { ...valid, version: 2 },
    { ...valid, profile: 'other' },
    { ...valid, workDir: 'relative' },
    { ...valid, readRoots: [] },
    { ...valid, readRoots: ['rel'] },
    { ...valid, defaultBranches: [] },
    { ...valid, exactCommands: [1] },
    Object.fromEntries(Object.entries(valid).filter(([k]) => k !== 'workDir')),
  ];
  for (const v of variants) {
    fs.writeFileSync(bad, typeof v === 'string' ? v : JSON.stringify(v));
    const r = await s.run(ok, bad);
    assert.equal(r.code, 2, JSON.stringify(v));
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /merge guard failed/);
  }
});

test('a copy of the guard in a symlinked folder still runs as a hook', async () => {
  const s = setup();
  const real = path.join(s.root, 'real');
  fs.mkdirSync(real);
  fs.copyFileSync(guard, path.join(real, 'merge-guard.mjs'));
  const link = path.join(s.root, 'link-dir');
  fs.symlinkSync(real, link);
  const r = await runCommand(process.execPath, [path.join(link, 'merge-guard.mjs'), s.cfgPath], {
    input: call('Bash', { command: MERGE }, s.work),
  });
  assert.equal(r.code, 0);
  assert.ok(reasonOf(r.stdout));
});

test('a pickaxe -S on git log is allowed', async () => {
  const s = setup();
  for (const command of ['git log -S foo --oneline', 'git log -Sfoo', 'git log -pS foo', 'git show -S foo']) {
    const r = await s.run(call('Bash', { command }, s.work));
    assert.deepEqual([r.code, r.stdout], [0, '{}'], command);
  }
});

test('blame -S with a path is denied even when bundled after other letters', async () => {
  const s = setup();
  for (const command of [
    'git blame -S /x f',
    'git blame -S/x f',
    'git blame -wS/x f',
    'git blame -wS /x f',
    'git blame -pwS/x f',
  ]) {
    const r = await s.run(call('Bash', { command }, s.work));
    assert.equal(r.code, 0, command);
    assert.match(reasonOf(r.stdout), /-S/, command);
  }
});
