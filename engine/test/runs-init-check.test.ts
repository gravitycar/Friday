import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { checkInit, type InitExpectation } from '../src/runs/init-check.js';
import type { InitInfo } from '../src/runs/stream.js';

const cwd = fs.realpathSync(os.tmpdir());

const expectation: InitExpectation = {
  plugins: [{ name: 'friday-reviews', skills: ['a'] }],
  mcpServers: ['friday'],
  cwd,
};

function init(over: Partial<InitInfo> = {}): InitInfo {
  return {
    sessionId: 's',
    cwd,
    permissionMode: 'dontAsk',
    plugins: ['friday-reviews', 'cc-plugin-x'],
    pluginErrors: [],
    skills: ['friday-reviews:a'],
    mcpServers: [{ name: 'friday', status: 'connected' }],
    mcpServerErrors: [],
    ...over,
  };
}

describe('checkInit', () => {
  it('passes the expected plugins, skills, server, mode and folder', () => {
    assert.deepEqual(checkInit(init(), expectation), []);
  });

  it('passes when the reported folder is a symlink to the expected one', () => {
    const link = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-init-')), 'l');
    fs.symlinkSync(cwd, link);
    assert.deepEqual(checkInit(init({ cwd: link }), expectation), []);
  });

  it('names an unexpected plugin', () => {
    const problems = checkInit(init({ plugins: ['friday-reviews', 'metarouter'] }), expectation);
    assert.equal(problems.length, 1);
    assert.match(problems[0] as string, /metarouter/);
  });

  it('flags a prefix lookalike that is not a built-in plugin', () => {
    const problems = checkInit(init({ plugins: ['friday-reviews', 'xcc-plugin-x'] }), expectation);
    assert.equal(problems.length, 1);
  });

  it('flags an expected plugin that did not load', () => {
    const problems = checkInit(init({ plugins: ['cc-plugin-x'], skills: [] }), expectation);
    assert.ok(problems.some((p) => p.includes('friday-reviews did not load')));
  });

  it('flags a missing skill', () => {
    const problems = checkInit(init({ skills: [] }), expectation);
    assert.equal(problems.length, 1);
    assert.match(problems[0] as string, /friday-reviews:a/);
  });

  it('flags plugin errors and MCP server errors', () => {
    assert.equal(checkInit(init({ pluginErrors: [{ message: 'bad' }] }), expectation).length, 1);
    assert.equal(checkInit(init({ mcpServerErrors: [{ message: 'bad' }] }), expectation).length, 1);
  });

  it('flags an extra MCP server, a failed one and a missing one', () => {
    const extra = checkInit(
      init({
        mcpServers: [
          { name: 'friday', status: 'connected' },
          { name: 'projsrv', status: 'connected' },
        ],
      }),
      expectation,
    );
    assert.equal(extra.length, 1);
    assert.match(extra[0] as string, /projsrv/);
    const failed = checkInit(init({ mcpServers: [{ name: 'friday', status: 'failed' }] }), expectation);
    assert.match(failed[0] as string, /failed/);
    assert.match(checkInit(init({ mcpServers: [] }), expectation)[0] as string, /friday did not load/);
  });

  it('flags any permission mode other than dontAsk', () => {
    for (const mode of ['default', 'acceptEdits', null]) {
      const problems = checkInit(init({ permissionMode: mode }), expectation);
      assert.equal(problems.length, 1);
      assert.match(problems[0] as string, /dontAsk/);
    }
  });

  it('flags a different or missing working folder', () => {
    assert.equal(checkInit(init({ cwd: '/somewhere/else' }), expectation).length, 1);
    assert.equal(checkInit(init({ cwd: null }), expectation).length, 1);
  });

  it('passes an extra plugin when it is expected', () => {
    const exp: InitExpectation = {
      ...expectation,
      plugins: [...expectation.plugins, { name: 'friday-extra', skills: ['b'] }],
    };
    const ok = init({ plugins: ['friday-reviews', 'friday-extra'], skills: ['friday-reviews:a', 'friday-extra:b'] });
    assert.deepEqual(checkInit(ok, exp), []);
  });

  it('passes no MCP servers on Bartleby', () => {
    assert.deepEqual(checkInit(init({ mcpServers: [] }), { ...expectation, mcpServers: [] }), []);
  });
});

describe('checkInit with a remote working folder', () => {
  const remote: InitExpectation = { ...expectation, cwd: '/srv/quickwin/work/tk_a', resolveCwd: (p) => p };

  it('compares the paths as given, without resolving them on this machine', () => {
    assert.deepEqual(checkInit(init({ cwd: '/srv/quickwin/work/tk_a' }), remote), []);
  });

  it('still reports a different folder', () => {
    const problems = checkInit(init({ cwd: '/srv/quickwin/work/tk_b' }), remote);
    assert.equal(problems.length, 1);
    assert.match(problems[0] ?? '', /not \/srv\/quickwin\/work\/tk_a/);
  });

  it('does not accept a missing folder', () => {
    assert.equal(checkInit(init({ cwd: null }), remote).length, 1);
  });
});
