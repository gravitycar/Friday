import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { runCommand, type ExecOptions, type ExecResult } from '../src/exec.js';
import { gitHttpAuthEnv } from '../src/credentials/git-auth.js';
import {
  checkTokenFormat,
  InvalidTokenFormatError,
  KeychainError,
  KeychainTokenStore,
  MemoryTokenStore,
  TokenMissingError,
} from '../src/credentials/tokens.js';

const GITLAB = 'glpat-' + 'x'.repeat(20); // gitleaks:allow
const SHORTCUT = '12345678-1234-1234-1234-123456789abc'; // gitleaks:allow
const SC_NEW = ['abc_de', 'x'.repeat(10), 'Y-'.repeat(71)].join('_'); // gitleaks:allow

function result(code: number, stdout = '', stderr = ''): ExecResult {
  return { code, signal: null, stdout, stderr, timedOut: false, aborted: false, overflowed: false };
}

function recorder(reply: ExecResult): {
  run: (cmd: string, args: readonly string[], opts?: ExecOptions) => Promise<ExecResult>;
  calls: { args: readonly string[]; input?: string }[];
} {
  const calls: { args: readonly string[]; input?: string }[] = [];
  return {
    calls,
    run: (_cmd, args, opts) => {
      calls.push({ args, input: opts?.input });
      return Promise.resolve(reply);
    },
  };
}

describe('token formats', () => {
  it('accepts a GitLab token and a Shortcut UUID', () => {
    checkTokenFormat('gitlab', GITLAB);
    checkTokenFormat('shortcut', SHORTCUT);
  });
  it('accepts the 160-character Shortcut shape and the bounds of its body', () => {
    assert.equal(SC_NEW.length, 160);
    checkTokenFormat('shortcut', SC_NEW);
    checkTokenFormat('shortcut', 'abc_de_' + 'k'.repeat(100)); // gitleaks:allow
    checkTokenFormat('shortcut', 'abc_de_' + 'k'.repeat(300)); // gitleaks:allow
  });
  it('rejects things that are not Shortcut tokens, naming both shapes', () => {
    const bad = [
      GITLAB,
      'https://app.shortcut.com/org/story/1',
      SC_NEW + ' ',
      SC_NEW + '"',
      'abc_de_' + 'k'.repeat(99),
      'abc_de_' + 'k'.repeat(301),
      'ABC_de_' + 'k'.repeat(150),
      'abcd_de_' + 'k'.repeat(150),
      'abc_d_' + 'k'.repeat(150),
      'abc-de-' + 'k'.repeat(150),
      '',
    ];
    for (const value of bad) {
      assert.throws(
        () => checkTokenFormat('shortcut', value),
        (e: unknown) => e instanceof InvalidTokenFormatError && /UUID, or three lowercase letters/.test(e.message),
        value.slice(0, 12),
      );
    }
  });
  it('rejects malformed tokens', () => {
    for (const bad of ['abc', GITLAB + ' x', GITLAB + '"']) {
      assert.throws(() => checkTokenFormat('gitlab', bad), InvalidTokenFormatError);
    }
  });
});

describe('keychain token store', () => {
  it('writes the token on stdin and never on the command line', async () => {
    const rec = recorder(result(0));
    await new KeychainTokenStore({ run: rec.run }).write('gitlab', GITLAB);
    assert.deepEqual(rec.calls[0]?.args, ['-i']);
    assert.ok(rec.calls[0]?.input?.includes(GITLAB));
  });
  it('reads with find-generic-password', async () => {
    const rec = recorder(result(0, GITLAB + '\n'));
    assert.equal(await new KeychainTokenStore({ run: rec.run }).read('gitlab'), GITLAB);
    assert.deepEqual(rec.calls[0]?.args, ['find-generic-password', '-s', 'friday-engine', '-a', 'gitlab', '-w']);
  });
  it('reports a missing item with the setup command', async () => {
    const store = new KeychainTokenStore({ run: recorder(result(44)).run });
    await assert.rejects(store.read('gitlab'), (e: Error) => {
      assert.ok(e instanceof TokenMissingError);
      assert.match(e.message, /friday token setup gitlab/);
      return true;
    });
  });
  it('reports other failures without the token', async () => {
    const store = new KeychainTokenStore({ run: recorder(result(51, '', 'x')).run });
    await assert.rejects(store.write('gitlab', GITLAB), (e: Error) => {
      assert.ok(e instanceof KeychainError && e.code === 51);
      assert.ok(!e.message.includes(GITLAB));
      return true;
    });
  });
  it('refuses a stored value in the wrong format', async () => {
    const store = new KeychainTokenStore({ run: recorder(result(0, 'nonsense')).run });
    await assert.rejects(store.read('gitlab'), InvalidTokenFormatError);
  });
});

describe('memory token store and git auth', () => {
  it('rejects an unset kind', async () => {
    await assert.rejects(new MemoryTokenStore().read('shortcut'), TokenMissingError);
  });
  it('builds a git environment that carries the token as a header', async () => {
    const env = await gitHttpAuthEnv(new MemoryTokenStore({ gitlab: GITLAB }));
    assert.equal(env['GIT_CONFIG_KEY_0'], 'http.https://gitlab.com/.extraHeader');
    const basic = env['GIT_CONFIG_VALUE_0']?.replace('Authorization: Basic ', '') ?? '';
    assert.equal(Buffer.from(basic, 'base64').toString(), `oauth2:${GITLAB}`);
    assert.equal(env['GIT_TERMINAL_PROMPT'], '0');
  });
});

const sh = (args: string[]): Promise<ExecResult> => runCommand('/usr/bin/security', args, { timeoutMs: 20_000 });
const keychainOk = process.platform === 'darwin' && existsSync('/usr/bin/security');

describe('keychain path check', () => {
  it('refuses a keychain path that does not exist without running security', () => {
    assert.throws(
      () => new KeychainTokenStore({ keychain: '/nonexistent/friday-test.keychain-db', run: () => assert.fail('ran') }),
      /does not exist/,
    );
  });
});

describe('real keychain round trip', { skip: keychainOk ? false : 'needs macOS /usr/bin/security' }, () => {
  it('writes, reads and replaces a token in a scratch keychain only', async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'friday-kc-'));
    const kc = path.join(dir, 'scratch.keychain-db');
    const pw = 'scratch-pass-' + process.pid; // gitleaks:allow
    const listBefore = (await sh(['list-keychains', '-d', 'user'])).stdout;
    const created = await sh(['create-keychain', '-p', pw, kc]);
    if (created.code !== 0) {
      rmSync(dir, { recursive: true, force: true });
      t.skip(`keychain creation not possible here: ${created.stderr.trim()}`);
      return;
    }
    try {
      const unlocked = await sh(['unlock-keychain', '-p', pw, kc]);
      if (unlocked.code !== 0) {
        t.skip(`scratch keychain could not be unlocked: ${unlocked.stderr.trim()}`);
        return;
      }
      const store = new KeychainTokenStore({ keychain: kc });
      await assert.rejects(store.read('gitlab'), TokenMissingError);
      await store.write('gitlab', GITLAB);
      assert.equal(await store.read('gitlab'), GITLAB);
      const second = 'glpat-' + 'y'.repeat(24); // gitleaks:allow
      await store.write('gitlab', second);
      assert.equal(await store.read('gitlab'), second);
      await store.write('shortcut', SHORTCUT);
      assert.equal(await store.read('shortcut'), SHORTCUT);
      const listAfter = (await sh(['list-keychains', '-d', 'user'])).stdout;
      assert.equal(listAfter, listBefore);
    } finally {
      await sh(['delete-keychain', kc]);
      rmSync(dir, { recursive: true, force: true });
    }
    assert.equal(existsSync(kc), false);
  });
});
