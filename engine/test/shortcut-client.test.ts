import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { MemoryTokenStore, TokenMissingError } from '../src/credentials/tokens.js';
import { runTokenSetup, TokenRejectedError, verifyToken } from '../src/credentials/token-setup.js';
import { HttpsShortcutTransport, Shortcut, ShortcutHttpError } from '../src/shortcut/client.js';
import { FakeShortcut } from './support/fake-shortcut.js';
import { startLocalServer, type LocalServer } from './support/local-http.js';
import { PassThrough } from 'node:stream';

const SC_TOKEN = '12345678-1234-1234-1234-123456789abc'; // gitleaks:allow
const servers: LocalServer[] = [];
after(async () => {
  for (const s of servers) await s.close();
});

describe('shortcut client', () => {
  it('follows next links up to the max', async () => {
    const fake = new FakeShortcut([
      [
        'search/stories',
        (_p, q) => ({
          data: [{ id: q?.['next'] ? 2 : 1 }],
          next: q?.['next'] ? null : '/api/v3/search/stories?next=abc',
        }),
      ],
    ]);
    const stories = await new Shortcut(fake).search('x');
    assert.deepEqual(
      stories.map((s) => s.id),
      [1, 2],
    );
  });
  it('returns only started iterations', async () => {
    const fake = new FakeShortcut([
      [
        'iterations',
        () => [
          { id: 1, status: 'started' },
          { id: 2, status: 'done' },
        ],
      ],
    ]);
    assert.deepEqual([...(await new Shortcut(fake).currentIterations())], [1]);
  });
  it('reads the token from the store, ignores the environment and fails loudly on 500', async () => {
    process.env['SHORTCUT_API_TOKEN'] = SC_TOKEN;
    try {
      const s = await startLocalServer((r, res) => {
        res.writeHead(r.url === '/boom' ? 500 : 200);
        res.end(r.url === '/boom' ? 'bad' : '{"mention_name":"mike"}');
      });
      servers.push(s);
      const t = new HttpsShortcutTransport({ tokens: new MemoryTokenStore({ shortcut: SC_TOKEN }), baseUrl: s.url });
      assert.deepEqual(await t.get('/member'), { mention_name: 'mike' });
      assert.equal(s.requests[0]?.headers['shortcut-token'], SC_TOKEN);
      await assert.rejects(
        t.get('/boom'),
        (e: unknown) => e instanceof ShortcutHttpError && !e.message.includes(SC_TOKEN),
      );
      const empty = new HttpsShortcutTransport({ tokens: new MemoryTokenStore(), baseUrl: s.url });
      await assert.rejects(empty.get('/member'), TokenMissingError);
    } finally {
      delete process.env['SHORTCUT_API_TOKEN'];
    }
  });
});

describe('token setup', () => {
  it('saves a piped token and never prints it', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on('data', (c: Buffer) => chunks.push(c.toString()));
    input.end(SC_TOKEN + '\n');
    const store = new MemoryTokenStore();
    const line = await runTokenSetup(
      'shortcut',
      { input, output },
      {
        store,
        verify: () => Promise.resolve({ account: 'mike', scopes: null, expiresAt: null }),
      },
    );
    assert.equal(await store.read('shortcut'), SC_TOKEN);
    assert.ok(!chunks.join('').includes(SC_TOKEN) && !line.includes(SC_TOKEN));
  });
  it('rejects a GitLab token without the api scope', async () => {
    const fakeFetch: typeof fetch = (url) => {
      const body = (typeof url === 'string' ? url : url instanceof URL ? url.href : url.url).endsWith('/user')
        ? { id: 1, username: 'm' }
        : { id: 1, name: 'n', scopes: ['read_api'], active: true, expires_at: null };
      return Promise.resolve(new Response(JSON.stringify(body)));
    };
    await assert.rejects(
      verifyToken('gitlab', 'glpat-' + 'a'.repeat(20), { fetch: fakeFetch }), // gitleaks:allow
      TokenRejectedError,
    );
  });
});
