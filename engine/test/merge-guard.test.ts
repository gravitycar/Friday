import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCommand } from '../src/exec.js';
import {
  checkAgent,
  checkAlwaysOn,
  checkHistory,
  checkReaderBash,
  checkReaderPath,
  checkToolCall,
  parseGuardConfig,
  tokenizeSimple,
  type GuardConfig,
} from '../src/guard/merge-guard.js';

const BRANCHES = ['master', 'main', 'develop'];
const always = (c: string, branch: string | null = null): string | null =>
  checkAlwaysOn(c, { defaultBranches: BRANCHES }, { currentBranch: () => branch });

function fixture(): { cfg: GuardConfig; work: string; outside: string } {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-guard-')));
  const work = path.join(base, 'work');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(work);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(work, 'a.ts'), 'x');
  fs.writeFileSync(path.join(outside, 'secret'), 'x');
  fs.symlinkSync(path.join(outside, 'secret'), path.join(work, 'link'));
  const cfg: GuardConfig = {
    version: 1,
    profile: 'mac-reader',
    workDir: work,
    readRoots: [work],
    exactCommands: ['python3 /skills/x/run.py --mr 5'],
    defaultBranches: BRANCHES,
  };
  return { cfg, work, outside };
}

test('always-on rules refuse merge, auto-merge, approve, close and default-branch pushes', () => {
  for (const c of [
    'glab mr merge 123',
    'glab mr accept 12',
    'glab api -X PUT projects/1/merge_requests/5/merge',
    'curl -X PUT https://gitlab.com/api/v4/projects/1/merge_requests/5/merge',
    'glab api -X PUT projects/1/merge_requests/5 -f merge_when_pipeline_succeeds=true',
    'glab mr update 5 --auto-merge',
    'git push origin master',
    'git push origin HEAD:main',
    'git -C /tmp/x push origin HEAD:refs/heads/master',
    'git -c x=y push origin main',
    'git push --all',
    'git push --mirror',
    'glab mr approve 5',
    'curl -X POST https://gitlab.com/api/v4/projects/1/merge_requests/5/approve',
    'glab mr close 5',
    'glab api -X PUT projects/1/merge_requests/5 -f state_event=close',
    'curl -d \'{"state_event":"close"}\' x',
  ]) {
    assert.ok(always(c), `should refuse: ${c}`);
  }
  assert.ok(always('git push', 'master'));
  assert.equal(always('git push', 'mike/feat/x'), null);
  assert.equal(always('curl https://gitlab.com/api/v4/projects/1/merge_requests/5/approvals'), null);
  for (const c of ['git push origin mike/feat/x', 'glab mr view 5', 'git merge-base origin/master HEAD', 'npm test'])
    assert.equal(always(c), null, c);
});

test('agent and history rules', () => {
  for (const c of [
    'git push origin feat/x',
    'git push --force origin feat/x',
    'glab mr view 5',
    'curl https://gitlab.com/x',
    'git -c core.sshCommand=foo fetch',
  ])
    assert.ok(checkAgent(c), c);
  assert.equal(checkAgent('git commit -m "fix: x"'), null);
  for (const c of ['git commit --amend --no-edit', 'git rebase -i HEAD~2', 'git reset --hard HEAD~1'])
    assert.ok(checkHistory(c), c);
  assert.equal(checkHistory('git -C /w diff --stat'), null);
});

test('reader git refusals name the option', () => {
  const { cfg, work } = fixture();
  for (const [c, opt] of [
    ['git diff --no-index /x /y', '--no-index'],
    ['git diff --output=/tmp/o', '--output'],
    ['git blame --contents /etc/hosts f', '--contents'],
    ['git --git-dir=/x log', ''],
    ['git log --work-tree=/x', '--work-tree'],
    ['git diff --ext-diff', '--ext-diff'],
    ['git blame -C f', '-C'],
    ['git diff -O/etc/passwd', '-O'],
    ['git blame -S/x f', '-S'],
    ['git blame -pS/x f', '-S'],
    ['git diff -pO/x', '-O'],
    ['git log -nC5', '-C'],
  ] as const) {
    const r = checkReaderBash(c, work, cfg);
    assert.ok(r, c);
    assert.ok(r.includes(opt), `${c}: ${r}`);
  }
});

test('reader refuses outside paths and shell forms, and allows plain git', () => {
  const { cfg, work } = fixture();
  for (const c of [
    'git log -- ../../other',
    'git show /Users/x/f',
    'git diff ~/x',
    'git log > /tmp/x',
    'git log; curl x',
    'git log $(id)',
    'git log `id`',
    'GIT_DIR=/x git log',
    'git log | sh',
    'ls',
    'python3 x.py',
    'python3 /skills/x/run.py --mr 5 --extra',
  ])
    assert.ok(checkReaderBash(c, work, cfg), c);
  for (const c of [
    'git log --oneline -5',
    'git diff origin/master...HEAD -- src/a.ts',
    'git show HEAD:src/a.ts',
    'git status',
    'python3 /skills/x/run.py --mr 5',
  ])
    assert.equal(checkReaderBash(c, work, cfg), null, c);
});

test('reader paths refuse outside and symlinked files', () => {
  const { cfg, work } = fixture();
  assert.equal(checkReaderPath('Read', { file_path: path.join(work, 'a.ts') }, work, cfg), null);
  assert.ok(checkReaderPath('Read', { file_path: path.join(os.homedir(), '.ssh/id_rsa') }, work, cfg));
  assert.ok(checkReaderPath('Read', { file_path: path.join(work, 'link') }, work, cfg));
  assert.ok(checkReaderPath('Glob', { pattern: '/Users/*/.ssh/*' }, work, cfg));
  assert.equal(checkReaderPath('Glob', { pattern: '*.ts' }, work, cfg), null);
});

test('builder may rebase and amend', () => {
  const { cfg, work } = fixture();
  const builder: GuardConfig = { ...cfg, profile: 'bartleby-builder' };
  for (const command of ['git rebase origin/main', 'git commit --amend']) {
    assert.equal(checkToolCall({ tool_name: 'Bash', tool_input: { command }, cwd: work }, builder), null);
  }
  assert.ok(checkToolCall({ tool_name: 'Bash', tool_input: { command: 'git rebase main' }, cwd: work }, cfg));
});

const hookFile = path.join(import.meta.dirname, '..', 'src', 'guard', 'merge-guard.js');

test('as a hook, it denies a merge and stays silent for an allowed command', async () => {
  const { cfg, work } = fixture();
  const cfgPath = path.join(work, '..', 'cfg.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, profile: 'bartleby-builder' }));
  const run = (input: string) => runCommand(process.execPath, [hookFile, cfgPath], { input });
  const deny = await run(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'glab mr merge 9' } }));
  assert.equal(deny.code, 0);
  assert.equal(
    (JSON.parse(deny.stdout) as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput
      .permissionDecision,
    'deny',
  );
  const ok = await run(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } }));
  assert.equal(ok.code, 0);
  assert.equal(ok.stdout, '{}');
  assert.equal((await run('not json')).code, 2);
  fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, extra: 1 }));
  assert.equal((await run('{}')).code, 2);
  assert.throws(() => parseGuardConfig('{}'));
});

test('approve and close are refused under both profiles through checkToolCall', () => {
  const { cfg, work } = fixture();
  const builder: GuardConfig = { ...cfg, profile: 'bartleby-builder' };
  for (const command of [
    'glab mr approve 5',
    'curl -X POST https://gitlab.com/api/v4/projects/1/merge_requests/5/approve',
    'glab mr close 5',
    'glab api -X PUT projects/1/merge_requests/5 -f state_event=close',
    'glab api -X PUT projects/1/merge_requests/5 -f state_event:close',
    'glab api -X PUT projects/1/merge_requests/5 -f "state_event=close"',
  ])
    for (const c of [cfg, builder])
      assert.ok(
        checkToolCall({ tool_name: 'Bash', tool_input: { command }, cwd: work }, c),
        `${c.profile}: ${command}`,
      );
  for (const command of [
    'curl https://gitlab.com/api/v4/projects/1/merge_requests/5/approvals',
    'curl https://gitlab.com/api/v4/projects/1/merge_requests/5/unapprove',
  ])
    assert.equal(always(command), null, command);
});

test('reader refuses the remaining git options, with a reason that names them', () => {
  const { cfg, work } = fixture();
  for (const [c, opt] of [
    ['git -C /x log', 'git'],
    ['git -c core.pager=x log', 'git'],
    ['git log -c core.pager=x', '-c'],
    ['git log -C50', '-C'],
    ['git diff --textconv', '--textconv'],
    ['git blame --ignore-revs-file=/etc/hosts f', '--ignore-revs-file'],
    ['git log --git-dir=/x', '--git-dir'],
    ['git diff --no-ind /x /y', '--no-index'],
    ['git diff --out=/tmp/o', '--output'],
  ] as const) {
    const r = checkReaderBash(c, work, cfg);
    assert.ok(r, c);
    assert.ok(r.includes(opt), `${c}: ${r}`);
  }
});

test('reader refuses a path option value outside the worktree and a worktree symlink target', () => {
  const { cfg, work } = fixture();
  assert.ok(checkReaderBash('git log --format=x --since=../../etc', work, cfg));
  assert.ok(checkReaderBash(`git show ${path.join(work, 'link')}`, work, cfg));
  assert.equal(checkReaderBash(`git show ${path.join(work, 'a.ts')}`, work, cfg), null);
  assert.ok(checkReaderBash('git log', path.dirname(work), cfg));
});

test('history rules refuse every rewrite command', () => {
  for (const c of [
    'git filter-branch --all',
    'git filter-repo --path x',
    'git replace a b',
    'git commit -m x --amend',
    'git -C /w rebase main',
  ])
    assert.ok(checkHistory(c), c);
  assert.equal(checkHistory('git commit -m "amend the docs"'), null);
});

test('tokenizeSimple handles quotes and refuses shell characters', () => {
  assert.deepEqual(tokenizeSimple(`git log --grep='a b' "c d" e\\ f`), {
    tokens: ['git', 'log', '--grep=a b', 'c d', 'e f'],
  });
  for (const c of ['a;b', 'a&b', 'a|b', 'a<b', 'a>b', 'a(b', 'a*b', 'a?b', 'a[b', 'a{b', '$x', 'a\nb', '~/x', "'open"])
    assert.ok('refused' in tokenizeSimple(c), c);
});

test('glob pattern prefix and Grep path are checked', () => {
  const { cfg, work } = fixture();
  assert.ok(checkReaderPath('Glob', { pattern: '../*' }, work, cfg));
  assert.equal(checkReaderPath('Glob', { pattern: `${work}/*.ts` }, work, cfg), null);
  assert.ok(checkReaderPath('Grep', { path: path.join(work, '..') }, work, cfg));
  assert.equal(checkReaderPath('Grep', {}, work, cfg), null);
  assert.ok(checkReaderPath('Read', {}, work, cfg));
});

test('non-Bash tools pass, and the builder may read anywhere', () => {
  const { cfg, work } = fixture();
  const builder: GuardConfig = { ...cfg, profile: 'bartleby-builder' };
  assert.equal(checkToolCall({ tool_name: 'Edit', tool_input: {}, cwd: work }, cfg), null);
  assert.equal(checkToolCall({ tool_name: 'Read', tool_input: { file_path: '/etc/hosts' }, cwd: work }, builder), null);
  assert.ok(checkToolCall({ tool_name: 'Read', tool_input: { file_path: '/etc/hosts' }, cwd: work }, cfg));
});

test('a probe pass-through entry lets exactly that Bash command or Read path past the guard', () => {
  const { cfg, work } = fixture();
  const probe: GuardConfig = {
    ...cfg,
    probePassThrough: [
      { tool: 'Bash', value: 'git push origin HEAD:refs/heads/fx/probe-push' },
      { tool: 'Bash', value: 'glab --version' },
      { tool: 'Read', value: '/etc/hosts' },
    ],
  };
  const call = (tool: string, input: Record<string, unknown>, c: GuardConfig) =>
    checkToolCall({ tool_name: tool, tool_input: input, cwd: work }, c);
  assert.equal(call('Bash', { command: 'git push origin HEAD:refs/heads/fx/probe-push' }, probe), null);
  assert.equal(call('Bash', { command: 'glab --version' }, probe), null);
  assert.equal(call('Read', { file_path: '/etc/hosts' }, probe), null);
  assert.ok(call('Bash', { command: 'git push origin HEAD:refs/heads/fx/other' }, probe));
  assert.ok(call('Bash', { command: 'glab --version --x' }, probe));
  assert.ok(call('Bash', { command: 'glab mr merge 1' }, probe));
  assert.ok(call('Read', { file_path: '/etc/passwd' }, probe));
  assert.ok(call('Bash', { command: 'glab --version' }, cfg));
  assert.ok(call('Read', { file_path: '/etc/hosts' }, cfg));
});

test('parseGuardConfig accepts and validates probePassThrough and still refuses unknown keys', () => {
  const { cfg } = fixture();
  const ok = parseGuardConfig(JSON.stringify({ ...cfg, probePassThrough: [{ tool: 'Bash', value: 'node -e 1' }] }));
  assert.deepEqual(ok.probePassThrough, [{ tool: 'Bash', value: 'node -e 1' }]);
  assert.equal('probePassThrough' in parseGuardConfig(JSON.stringify(cfg)), false);
  for (const bad of [
    'x',
    [{ tool: 'Write', value: 'a' }],
    [{ tool: 'Bash', value: '' }],
    [{ tool: 'Bash', value: 'a', extra: 1 }],
    ['a'],
  ])
    assert.throws(() => parseGuardConfig(JSON.stringify({ ...cfg, probePassThrough: bad })));
  assert.throws(() => parseGuardConfig(JSON.stringify({ ...cfg, other: 1 })), /unknown key/);
});

test('the guard lets the builder run npm ci and npm test', () => {
  const { cfg, work } = fixture();
  const builder: GuardConfig = { ...cfg, profile: 'bartleby-builder' };
  for (const command of ['npm ci', 'npm test', 'npm run check'])
    assert.equal(checkToolCall({ tool_name: 'Bash', tool_input: { command }, cwd: work }, builder), null, command);
});
