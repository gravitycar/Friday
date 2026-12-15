import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { PassThrough } from 'node:stream';
import { runTokenSetup, TokenRejectedError, verifyToken, type TokenCheck } from '../src/credentials/token-setup.js';
import { MemoryTokenStore } from '../src/credentials/tokens.js';
import { startLocalServer, type LocalServer } from './support/local-http.js';

const GITLAB = 'glpat-' + 'a'.repeat(20); // gitleaks:allow
const SHORTCUT = '12345678-1234-1234-1234-123456789abc'; // gitleaks:allow
const servers: LocalServer[] = [];
after(async () => {
  for (const s of servers) await s.close();
});

class FakeTty extends PassThrough {
  isTTY = true;
  rawModes: boolean[] = [];
  setRawMode(on: boolean): void {
    this.rawModes.push(on);
  }
}

function capture(): { output: PassThrough; text: () => string } {
  const output = new PassThrough();
  const chunks: string[] = [];
  output.on('data', (c: Buffer) => chunks.push(c.toString()));
  return { output, text: () => chunks.join('') };
}

const okCheck =
  (over: Partial<TokenCheck> = {}) =>
  (): Promise<TokenCheck> =>
    Promise.resolve({ account: 'mike', scopes: ['api'], expiresAt: null, ...over });

function gitlabFetch(info: Record<string, unknown>): typeof fetch {
  return (url) => {
    const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
    const body = href.endsWith('/user') ? { id: 1, username: 'm' } : { id: 1, name: 'n', ...info };
    return Promise.resolve(new Response(JSON.stringify(body)));
  };
}

describe('token setup input', () => {
  it('saves a piped token once and prints the account and scopes but not the token', async () => {
    const input = new PassThrough();
    const { output, text } = capture();
    input.end(GITLAB + '\n');
    const store = new MemoryTokenStore();
    let writes = 0;
    const origWrite = store.write.bind(store);
    store.write = (k, t) => {
      writes++;
      return origWrite(k, t);
    };
    const line = await runTokenSetup('gitlab', { input, output }, { store, verify: okCheck() });
    assert.equal(writes, 1);
    assert.equal(await store.read('gitlab'), GITLAB);
    assert.match(line, /mike/);
    assert.match(line, /scopes: api/);
    assert.ok(!text().includes(GITLAB));
  });

  it('reads a typed token with no echo, honors backspace and restores raw mode', async () => {
    const input = new FakeTty();
    const { output, text } = capture();
    const store = new MemoryTokenStore();
    const pending = runTokenSetup('gitlab', { input, output }, { store, verify: okCheck() });
    setImmediate(() => {
      input.write(GITLAB + 'Z');
      input.write('\u007f');
      input.write('\r');
    });
    await pending;
    assert.equal(await store.read('gitlab'), GITLAB);
    assert.deepEqual(input.rawModes, [true, false]);
    assert.ok(!text().includes(GITLAB));
    assert.ok(text().startsWith('GitLab token: '));
  });

  it('cancels on Ctrl-C, restores raw mode and writes nothing', async () => {
    const input = new FakeTty();
    const { output } = capture();
    const store = new MemoryTokenStore();
    const pending = runTokenSetup('gitlab', { input, output }, { store, verify: okCheck() });
    setImmediate(() => input.write('glpat-abc\u0003'));
    await assert.rejects(pending, (e: Error) => e instanceof TokenRejectedError && e.message === 'cancelled');
    assert.deepEqual(input.rawModes, [true, false]);
    await assert.rejects(store.read('gitlab'));
  });

  it('rejects an empty token and a malformed token without writing', async () => {
    for (const text of ['\n', 'nonsense\n']) {
      const input = new PassThrough();
      input.end(text);
      const store = new MemoryTokenStore();
      await assert.rejects(
        runTokenSetup('gitlab', { input, output: capture().output }, { store, verify: okCheck() }),
        TokenRejectedError,
      );
      await assert.rejects(store.read('gitlab'));
    }
  });

  it('writes nothing when verification rejects the token', async () => {
    const input = new PassThrough();
    input.end(GITLAB + '\n');
    const store = new MemoryTokenStore();
    const verify = (): Promise<TokenCheck> => Promise.reject(new TokenRejectedError('no'));
    await assert.rejects(runTokenSetup('gitlab', { input, output: capture().output }, { store, verify }));
    await assert.rejects(store.read('gitlab'));
  });
});

describe('token verification', () => {
  it('rejects a token without the api scope', async () => {
    const f = gitlabFetch({ scopes: ['read_api'], active: true, expires_at: null });
    await assert.rejects(verifyToken('gitlab', GITLAB, { fetch: f }), /api scope/);
  });
  it('rejects an inactive token', async () => {
    const f = gitlabFetch({ scopes: ['api'], active: false, expires_at: null });
    await assert.rejects(verifyToken('gitlab', GITLAB, { fetch: f }), TokenRejectedError);
  });
  it('accepts an active token with the api scope', async () => {
    const f = gitlabFetch({ scopes: ['api'], active: true, expires_at: '2027-06-01' });
    assert.deepEqual(await verifyToken('gitlab', GITLAB, { fetch: f }), {
      account: 'm',
      scopes: ['api'],
      expiresAt: '2027-06-01',
    });
  });
  it('says GitLab refused a 401 without echoing the token', async () => {
    const f: typeof fetch = () => Promise.resolve(new Response('{}', { status: 401 }));
    await assert.rejects(verifyToken('gitlab', GITLAB, { fetch: f }), (e: Error) => {
      assert.ok(e instanceof TokenRejectedError);
      assert.ok(!e.message.includes(GITLAB));
      return true;
    });
  });
  it('names the call and the status when GitLab refuses the token', async () => {
    const calls: string[] = [];
    const refuseOn =
      (suffix: string, status: number): typeof fetch =>
      (url) => {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        calls.push(href);
        if (href.endsWith(suffix)) return Promise.resolve(new Response('{}', { status }));
        return Promise.resolve(new Response(JSON.stringify({ id: 1, username: 'm' })));
      };
    const cases: [string, number, string][] = [
      ['/user', 401, 'GitLab refused this token (GET /user: 401)'],
      ['/user', 403, 'GitLab refused this token (GET /user: 403)'],
      ['/personal_access_tokens/self', 401, 'GitLab refused this token (GET /personal_access_tokens/self: 401)'],
      ['/personal_access_tokens/self', 403, 'GitLab refused this token (GET /personal_access_tokens/self: 403)'],
    ];
    for (const [suffix, status, message] of cases) {
      await assert.rejects(verifyToken('gitlab', GITLAB, { fetch: refuseOn(suffix, status) }), (e: Error) => {
        assert.ok(e instanceof TokenRejectedError);
        assert.equal(e.message, message);
        assert.ok(!e.message.includes(GITLAB) && !e.message.includes(GITLAB.slice(-4)));
        return true;
      });
    }
  });
  it('prints an expiry warning when the token expires within 14 days', async () => {
    const now = new Date('2026-12-14T00:00:00Z');
    const run = async (expiresAt: string): Promise<string> => {
      const input = new PassThrough();
      input.end(GITLAB + '\n');
      const { output, text } = capture();
      await runTokenSetup(
        'gitlab',
        { input, output },
        { store: new MemoryTokenStore(), verify: okCheck({ expiresAt }), now: () => now },
      );
      return text();
    };
    assert.match(await run('2026-12-19T00:00:00Z'), /Warning: this token expires in 5 day/);
    assert.ok(!(await run('2027-06-01T00:00:00Z')).includes('Warning'));
  });
  it('verifies a Shortcut token against the member endpoint with the Shortcut-Token header', async () => {
    const s = await startLocalServer((_r, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"mention_name":"mike"}');
    });
    servers.push(s);
    const check = await verifyToken('shortcut', SHORTCUT, { shortcutBaseUrl: s.url });
    assert.equal(check.account, 'mike');
    assert.equal(s.requests[0]?.headers['shortcut-token'], SHORTCUT);
  });
});
