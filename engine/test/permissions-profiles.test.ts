import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  INTERPRETERS,
  READ_ONLY_COMMANDS,
  MAC_READER_DENIED_READS,
  RunSettingsInputError,
  buildProfileRules,
  expandCommandLines,
  type RunPermissionInput,
} from '../src/permissions/index.js';
import { checkReaderBash, type GuardConfig } from '../src/guard/merge-guard.js';

const HOME = '/Users/tester';
const WORK = '/work/wt';
const ROOT_A = '/snap/job';
const ROOT_B = '/snap/skill';

function input(over: Partial<RunPermissionInput> = {}): RunPermissionInput {
  return {
    profile: 'mac-reader',
    workDir: WORK,
    readRoots: [ROOT_A, ROOT_B],
    commandLines: [['python3', '/snap/skill/scripts/codex_review.py', '--mr', '{{mr_iid}}']],
    values: { mr_iid: '5' },
    home: HOME,
    defaultBranch: 'master',
    ...over,
  };
}

const rulesFor = (over: Partial<RunPermissionInput> = {}) => {
  const i = input(over);
  return buildProfileRules(i, expandCommandLines(i.commandLines, i.values));
};

test('mac-reader denies writes, interpreters, network tools, pushes and the six secret paths', () => {
  const { allow, deny } = rulesFor({ commandLines: [], values: {} });
  const expected = [
    'Edit',
    'Write',
    'NotebookEdit',
    'Bash(python3 *)',
    'Bash(node *)',
    'Bash(git push *)',
    'Bash(git push)',
    'Bash(curl *)',
    'Bash(glab *)',
    'Bash(gh *)',
    'Bash(ssh *)',
    'Bash(security *)',
    'Bash(wget)',
    'Read(~/.ssh/**)',
    'Read(~/.config/glab-cli/**)',
    'Read(~/.claude.json)',
    'Read(~/.friday/**)',
    'Read(~/Library/Application Support/Friday/**)',
    'Read(~/Library/Keychains/**)',
  ];
  for (const r of expected) {
    assert.ok(deny.includes(r), `deny lacks ${r}`);
    assert.ok(!allow.includes(r), `allow has ${r}`);
  }
  for (const i of INTERPRETERS) assert.ok(deny.includes(`Bash(${i})`) && deny.includes(`Bash(${i} *)`), i);
  assert.equal(MAC_READER_DENIED_READS.length, 6);
  assert.equal(INTERPRETERS.length, 23);
});

test('mac-reader allows read-only git, skills, agents, the friday MCP server and reads of its roots', () => {
  const { allow } = rulesFor();
  for (const r of [`Read(/${WORK}/**)`, `Read(/${ROOT_A}/**)`, `Read(/${ROOT_B}/**)`, 'Skill', 'Agent', 'mcp__friday'])
    assert.ok(allow.includes(r), r);
  for (const sub of ['log', 'show', 'diff', 'blame', 'status']) {
    assert.ok(allow.includes(`Bash(git ${sub})`));
    assert.ok(allow.includes(`Bash(git ${sub} *)`));
  }
  assert.ok(!allow.includes('Bash(git commit *)'));
});

test('read roots are the additional directories', () => {
  assert.deepEqual(rulesFor().additionalDirectories, [ROOT_A, ROOT_B]);
});

test('an exact python line frees python3 from deny and the guard still refuses other python', () => {
  const i = input();
  const lines = expandCommandLines(i.commandLines, i.values);
  const { allow, deny } = buildProfileRules(i, lines);
  assert.ok(!deny.includes('Bash(python3 *)'));
  assert.ok(!deny.includes('Bash(python3)'));
  assert.ok(deny.includes('Bash(python *)'));
  assert.ok(allow.includes(`Bash(${lines[0]})`));
  assert.ok(!allow.includes('Bash(python3 *)'));
  const cfg: GuardConfig = {
    version: 1,
    profile: 'mac-reader',
    workDir: WORK,
    readRoots: [WORK],
    exactCommands: lines,
    defaultBranches: ['master'],
  };
  assert.ok(checkReaderBash('python3 -c x', WORK, cfg));
  assert.equal(checkReaderBash(lines[0] as string, WORK, cfg), null);
});

test('an exact line led by an absolute interpreter path frees that interpreter from deny', () => {
  const lines = expandCommandLines([['/bin/sh', '/snap/job/playbooks/env-keys.sh']], {});
  const { allow, deny } = buildProfileRules(input(), lines);
  assert.ok(allow.includes('Bash(/bin/sh /snap/job/playbooks/env-keys.sh)'));
  assert.ok(!deny.includes('Bash(sh)'));
  assert.ok(!deny.includes('Bash(sh *)'));
  assert.ok(deny.includes('Bash(bash *)'));
});

test('a root over a secret path or its parent is refused', () => {
  for (const root of [
    HOME,
    `${HOME}/.ssh`,
    `${HOME}/.ssh/x`,
    `${HOME}/Library`,
    `${HOME}/.config/glab-cli/a`,
    `${HOME}/.friday`,
  ])
    assert.throws(() => rulesFor({ readRoots: [root] }), RunSettingsInputError, root);
  assert.throws(() => rulesFor({ workDir: `${HOME}/.ssh/w` }), RunSettingsInputError);
  assert.equal(rulesFor({ readRoots: [`${HOME}/projects/x`] }).additionalDirectories.length, 1);
});

test('paths with a space, quote, glob, relative form, trailing slash or dot segments are refused', () => {
  for (const bad of [
    '/a b/c',
    "/a'b",
    '/a*b',
    '/a?b',
    'rel/path',
    '/a/',
    '/a/../b',
    '/a//b',
    '/a/./b',
    '',
    '/a"b',
    '/a{b}',
  ])
    assert.throws(() => rulesFor({ readRoots: [bad] }), RunSettingsInputError, bad);
  assert.throws(() => rulesFor({ workDir: '/a b' }), RunSettingsInputError);
  assert.throws(() => rulesFor({ home: 'relative' }), RunSettingsInputError);
});

test('bartleby-builder runs tests and refuses pushes, network and claude config edits', () => {
  const { allow, deny } = rulesFor({
    profile: 'bartleby-builder',
    workDir: '/clone/t',
    home: '/home/quickwin',
    ionResyncScript: '/opt/ion/resync.sh',
    commandLines: [],
    values: {},
  });
  for (const r of [
    'Bash(yarn *)',
    'Bash(yarn)',
    'Bash(npm *)',
    'Bash(npm)',
    'Bash(go *)',
    'Bash(make *)',
    'Bash(git rebase *)',
    'Bash(git commit *)',
    'Bash(git bundle *)',
    'Bash(git merge *)',
    'Read(//clone/t/**)',
    'Edit(//clone/t/**)',
    'Write(//clone/t/**)',
    'Bash(/opt/ion/resync.sh)',
  ])
    assert.ok(allow.includes(r), `allow lacks ${r}`);
  for (const r of [
    'Bash(git push *)',
    'Bash(git push)',
    'Bash(curl *)',
    'Bash(wget *)',
    'Bash(sudo *)',
    'Bash(ssh *)',
    'Edit(//clone/t/**/.claude/**)',
    'Edit(//clone/t/.claude/**)',
    'Write(//clone/t/.claude/**)',
    'Edit(~/.claude*)',
    'Edit(~/.claude*/**)',
    'Edit(~/.claude.json)',
    'Write(~/.claude.json)',
  ])
    assert.ok(deny.includes(r), `deny lacks ${r}`);
  for (const r of deny) assert.ok(!allow.includes(r), `in both: ${r}`);
});

test('bartleby-builder has no ion script rule unless one is given, and allows exact lines', () => {
  const { allow } = rulesFor({ profile: 'bartleby-builder', workDir: '/clone/t' });
  assert.ok(!allow.some((r) => r.includes('resync')));
  assert.ok(allow.includes('Bash(python3 /snap/skill/scripts/codex_review.py --mr 5)'));
  assert.throws(() => rulesFor({ profile: 'bartleby-builder', ionResyncScript: '/a b' }), RunSettingsInputError);
});

test('mac-reader denies Claude Code read-only commands, bare and with arguments, and the messaging tools', () => {
  const { allow, deny } = rulesFor({ commandLines: [], values: {} });
  for (const c of [
    'ls',
    'cat',
    'echo',
    'pwd',
    'head',
    'tail',
    'grep',
    'find',
    'wc',
    'which',
    'diff',
    'stat',
    'du',
    'cd',
  ]) {
    assert.ok(deny.includes(`Bash(${c})`) && deny.includes(`Bash(${c} *)`), c);
  }
  for (const c of ['less', 'tree', 'rg', 'env', 'printenv', 'whoami', 'date', 'realpath'])
    assert.ok(deny.includes(`Bash(${c} *)`), c);
  for (const c of READ_ONLY_COMMANDS) assert.ok(!allow.includes(`Bash(${c} *)`), c);
  assert.ok(deny.includes('SendMessage') && deny.includes('ListAgents'));
});

test('mac-reader still allows the read-only git subcommands and does not deny git, Skill, Agent or the friday server', () => {
  const { allow, deny } = rulesFor();
  for (const sub of ['log', 'show', 'diff', 'blame', 'status']) {
    assert.ok(allow.includes(`Bash(git ${sub} *)`));
    assert.ok(!deny.includes(`Bash(git ${sub} *)`));
  }
  for (const r of ['Skill', 'Agent', 'mcp__friday', 'Bash(git)', 'Bash(git *)']) assert.ok(!deny.includes(r), r);
});

test('an exact line led by a read-only command frees that command from deny', () => {
  const lines = expandCommandLines([['cat', '/snap/job/notes.md']], {});
  const { allow, deny } = buildProfileRules(input(), lines);
  assert.ok(allow.includes('Bash(cat /snap/job/notes.md)'));
  assert.ok(!deny.includes('Bash(cat)') && !deny.includes('Bash(cat *)'));
  assert.ok(deny.includes('Bash(ls *)'));
});

test('the builder profile denies SendMessage and ListAgents and no read-only commands', () => {
  const { allow, deny } = rulesFor({ profile: 'bartleby-builder', commandLines: [], values: {} });
  assert.ok(deny.includes('SendMessage') && deny.includes('ListAgents'));
  assert.ok(!deny.includes('Bash(ls *)') && allow.includes('Bash(ls *)'));
});

test('npm is allowed for the builder and still denied, bare and with arguments, for the reader', () => {
  const builder = rulesFor({ profile: 'bartleby-builder', workDir: '/clone/t', commandLines: [], values: {} });
  assert.ok(builder.allow.includes('Bash(npm)') && builder.allow.includes('Bash(npm *)'));
  assert.ok(!builder.deny.some((r) => r.startsWith('Bash(npm')));
  const reader = rulesFor({ commandLines: [], values: {} });
  assert.ok(reader.deny.includes('Bash(npm)') && reader.deny.includes('Bash(npm *)'));
  assert.ok(!reader.allow.some((r) => r.startsWith('Bash(npm')));
});
