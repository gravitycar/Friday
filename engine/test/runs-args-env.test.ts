import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { buildAgentEnv, assertNoServiceToken } from '../src/runs/agent-env.js';
import { buildClaudeArgs } from '../src/runs/claude-args.js';
import { AgentEnvError, RunLaunchError } from '../src/runs/errors.js';
import { writeMcpConfig } from '../src/runs/mcp-config.js';
import { renderRunFiles } from '../src/permissions/run-settings.js';
import { tempRoot, restoreRoot } from './support/temp-root.js';

const base = {
  settingsPath: '/s/settings.json',
  mcpConfigPath: '/s/mcp.json' as string | null,
  pluginDirs: ['/snap'],
  model: 'opus',
  budgetUsd: 5,
  sessionName: 'friday-reviews-tk-abc',
};

describe('claude args and agent env', () => {
  it('passes the fixed isolation flags', () => {
    const args = buildClaudeArgs(base);
    assert.equal(args[args.indexOf('--setting-sources') + 1], '');
    assert.equal(args[args.indexOf('--permission-mode') + 1], 'dontAsk');
    for (const flag of ['--strict-mcp-config', '--verbose', '--mcp-config', '--plugin-dir'])
      assert.ok(args.includes(flag));
  });

  it('never names a permission bypass', () => {
    const joined = buildClaudeArgs(base).join(' ');
    assert.ok(!joined.includes(['dangerously', 'skip', 'permissions'].join('-')));
    assert.ok(!joined.includes(['bypass', 'Permissions'].join('')));
  });

  it('omits the MCP config on Bartleby', () => {
    const args = buildClaudeArgs({ ...base, mcpConfigPath: null });
    assert.ok(args.includes('--strict-mcp-config'));
    assert.ok(!args.includes('--mcp-config'));
  });

  it('rejects bad input', () => {
    assert.throws(() => buildClaudeArgs({ ...base, budgetUsd: 0 }), RunLaunchError);
    assert.throws(() => buildClaudeArgs({ ...base, settingsPath: 'rel' }), RunLaunchError);
    assert.throws(() => buildClaudeArgs({ ...base, model: 'gpt' }), RunLaunchError);
  });

  it('builds the environment from an allowlist', () => {
    process.env['SHORTCUT_API_TOKEN'] = 'x'; // gitleaks:allow
    try {
      const env = buildAgentEnv({ host: 'mac', home: '/h', user: 'u', path: '/usr/bin', tmpdir: '/t' });
      assert.ok(!('SHORTCUT_API_TOKEN' in env));
      assert.equal(env['CLAUDE_CODE_DISABLE_CLAUDE_MDS'], '1');
    } finally {
      delete process.env['SHORTCUT_API_TOKEN'];
    }
  });

  it('sets the editor variables to /usr/bin/true on both hosts', () => {
    for (const host of ['mac', 'bartleby'] as const) {
      const env = buildAgentEnv({ host, home: '/h', user: 'u', path: '/usr/bin', tmpdir: '/t' });
      for (const name of ['GIT_EDITOR', 'GIT_SEQUENCE_EDITOR', 'EDITOR']) assert.equal(env[name], '/usr/bin/true');
    }
  });

  it('refuses a login token on the Mac and token-shaped values', () => {
    assert.throws(
      () => buildAgentEnv({ host: 'mac', home: '/h', user: 'u', path: '/p', tmpdir: '/t', claudeOAuthToken: 'a' }),
      AgentEnvError,
    );
    assert.throws(() => assertNoServiceToken({ X: 'glpat-abc' }), AgentEnvError); // gitleaks:allow
    const bart = buildAgentEnv({
      host: 'bartleby',
      home: '/h',
      user: 'u',
      path: '/p',
      tmpdir: '/t',
      claudeOAuthToken: 'a',
    });
    assert.equal(bart['CLAUDE_CODE_OAUTH_TOKEN'], 'a');
  });
});

const BYPASS_FLAG = ['dangerously', 'skip', 'permissions'].join('-');
const BYPASS_MODE = ['bypass', 'Permissions'].join('');
const SECRET_NAMES = ['GITLAB_TOKEN', 'SHORTCUT_API_TOKEN', 'ANTHROPIC_API_KEY', 'SSH_AUTH_SOCK', 'CLAUDE_CONFIG_DIR'];
const ALLOWED_KEYS = [
  'HOME',
  'USER',
  'LOGNAME',
  'PATH',
  'TMPDIR',
  'SHELL',
  'LANG',
  'CLAUDE_CODE_DISABLE_CLAUDE_MDS',
  'CLAUDE_CODE_DISABLE_AUTO_MEMORY',
  'DISABLE_AUTOUPDATER',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_TERMINAL_PROMPT',
  'GIT_EDITOR',
  'GIT_SEQUENCE_EDITOR',
  'EDITOR',
].sort();

describe('claude args safety rows', () => {
  it('passes the exact fixed flags in order', () => {
    const args = buildClaudeArgs(base);
    assert.deepEqual(args, [
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--setting-sources',
      '',
      '--settings',
      '/s/settings.json',
      '--permission-mode',
      'dontAsk',
      '--strict-mcp-config',
      '--mcp-config',
      '/s/mcp.json',
      '--plugin-dir',
      '/snap',
      '--model',
      'opus',
      '--max-budget-usd',
      '5',
      '-n',
      'friday-reviews-tk-abc',
    ]);
  });

  it('keeps the same safety flags for every model, budget and plugin set', () => {
    for (const model of ['opus', 'sonnet', 'haiku']) {
      for (const mcpConfigPath of ['/s/mcp.json', null]) {
        const args = buildClaudeArgs({ ...base, model, mcpConfigPath, pluginDirs: ['/a', '/b'], budgetUsd: 0.5 });
        assert.equal(args[args.indexOf('--setting-sources') + 1], '');
        assert.equal(args[args.indexOf('--permission-mode') + 1], 'dontAsk');
        assert.ok(args.includes('--strict-mcp-config'));
        assert.equal(args.filter((a) => a === '--plugin-dir').length, 2);
        assert.ok(!args.includes(BYPASS_FLAG) && !args.includes(BYPASS_MODE));
      }
    }
  });

  it('rejects every malformed session name, relative path and non-finite budget', () => {
    for (const sessionName of ['', 'Upper', 'has space', 'a'.repeat(81), 'under_score'])
      assert.throws(() => buildClaudeArgs({ ...base, sessionName }), RunLaunchError);
    assert.throws(() => buildClaudeArgs({ ...base, mcpConfigPath: 'mcp.json' }), RunLaunchError);
    assert.throws(() => buildClaudeArgs({ ...base, pluginDirs: ['snap'] }), RunLaunchError);
    for (const budgetUsd of [-1, Number.NaN, Number.POSITIVE_INFINITY])
      assert.throws(() => buildClaudeArgs({ ...base, budgetUsd }), RunLaunchError);
  });

  it('names no bypass in the settings files or the MCP config', async () => {
    const root = tempRoot();
    try {
      const mcp = path.join(root, 'mcp.json');
      await writeMcpConfig(mcp, { command: '/bin/echo', args: [] }, 'rb_token');
      const files = renderRunFiles(
        {
          profile: 'mac-reader',
          commandLines: [],
          workDir: path.join(root, 'work'),
          readRoots: [path.join(root, 'snap')],
          values: {},
          home: '/Users/someone',
          defaultBranch: 'master',
        },
        path.join(root, 'settings'),
      );
      const texts = [fs.readFileSync(mcp, 'utf8'), ...Object.values(files.files)];
      const joined = texts.join('\n');
      assert.ok(!joined.includes(BYPASS_FLAG));
      assert.ok(!new RegExp(`(?<![A-Za-z])${BYPASS_MODE}(?![A-Za-z])`).test(joined));
    } finally {
      restoreRoot();
    }
  });
});

describe('agent env safety rows', () => {
  it('holds exactly the allowlisted keys on the Mac with the engine secrets set', () => {
    for (const name of SECRET_NAMES) process.env[name] = 'x'; // gitleaks:allow
    try {
      const env = buildAgentEnv({ host: 'mac', home: '/h', user: 'u', path: '/usr/bin', tmpdir: '/t' });
      assert.deepEqual(Object.keys(env).sort(), ALLOWED_KEYS);
      for (const name of SECRET_NAMES) assert.ok(!(name in env));
      assert.equal(env['CLAUDE_CODE_DISABLE_CLAUDE_MDS'], '1');
      assert.equal(env['CLAUDE_CODE_DISABLE_AUTO_MEMORY'], '1');
      assert.equal(env['GIT_CONFIG_GLOBAL'], '/dev/null');
      assert.doesNotThrow(() => assertNoServiceToken(env));
    } finally {
      for (const name of SECRET_NAMES) delete process.env[name];
    }
  });

  it('adds only the login token on Bartleby', () => {
    const env = buildAgentEnv({
      host: 'bartleby',
      home: '/h',
      user: 'u',
      path: '/p',
      tmpdir: '/t',
      claudeOAuthToken: 'a',
    });
    assert.deepEqual(Object.keys(env).sort(), [...ALLOWED_KEYS, 'CLAUDE_CODE_OAUTH_TOKEN'].sort());
    assert.doesNotThrow(() => assertNoServiceToken(env));
  });

  it('refuses token-like names and token-shaped values', () => {
    for (const key of [
      'GITLAB_TOKEN',
      'MY_SECRET',
      'DB_PASSWORD',
      'OPENAI_API_KEY',
      'PRIVATE_X',
      'CREDENTIAL',
      'SSH_AUTH_SOCK',
    ])
      assert.throws(() => assertNoServiceToken({ [key]: 'v' }), AgentEnvError);
    for (const value of ['glpat-abc', 'gldt-abc', 'glrt-abc'])
      // gitleaks:allow
      assert.throws(() => assertNoServiceToken({ X: `pre ${value}` }), AgentEnvError);
    assert.doesNotThrow(() => assertNoServiceToken({ HOME: '/h', PATH: '/p' }));
  });

  it('refuses a value that has the Shortcut token shape', () => {
    const fake = ['abc_de', 'x'.repeat(10), 'Y-'.repeat(71)].join('_'); // gitleaks:allow
    assert.throws(() => assertNoServiceToken({ X: fake }), AgentEnvError);
    assert.throws(() => assertNoServiceToken({ X: `a=${fake}` }), AgentEnvError);
    assert.doesNotThrow(() => assertNoServiceToken({ X: 'some_ab_short_value', Y: 'abc_de_' + 'k'.repeat(50) }));
  });
});
