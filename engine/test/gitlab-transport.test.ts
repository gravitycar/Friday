import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { MemoryTokenStore } from '../src/credentials/tokens.js';
import {
  GitLabNetworkError,
  GitLabResponseError,
  InvalidApiPathError,
  MergeRefusedError,
} from '../src/gitlab/errors.js';
import { HttpsGitLabTransport, splitApiPath } from '../src/gitlab/transport.js';
import { startLocalServer, type LocalServer } from './support/local-http.js';

const TOKEN = 'glpat-' + 'a'.repeat(20); // gitleaks:allow
const TOKEN2 = 'glpat-' + 'b'.repeat(20); // gitleaks:allow
const servers: LocalServer[] = [];
after(async () => {
  for (const s of servers) await s.close();
});
async function serve(handler: Parameters<typeof startLocalServer>[0]): Promise<LocalServer> {
  const s = await startLocalServer(handler);
  servers.push(s);
  return s;
}
const ok: Parameters<typeof startLocalServer>[0] = (_r, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end('{"ok":true}');
};

describe('https transport', () => {
  it('sends the token in a header and a JSON body on writes', async () => {
    const s = await serve(ok);
    const t = new HttpsGitLabTransport({ tokens: new MemoryTokenStore({ gitlab: TOKEN }), baseUrl: s.url });
    await t.send({
      method: 'POST',
      path: 'projects/a%2Fb/merge_requests/5/notes',
      query: [],
      body: { body: 'x' },
      accept: 'json',
    });
    const r = s.requests[0];
    assert.equal(r?.headers['private-token'], TOKEN);
    assert.equal(r?.headers['content-type'], 'application/json');
    assert.ok(!r?.url.includes(TOKEN));
    assert.equal(r?.url, '/projects/a%2Fb/merge_requests/5/notes');
  });
  it('refuses a merge before sending', async () => {
    const s = await serve(ok);
    const t = new HttpsGitLabTransport({ tokens: new MemoryTokenStore({ gitlab: TOKEN }), baseUrl: s.url });
    await assert.rejects(
      t.send({ method: 'PUT', path: 'projects/a%2Fb/merge_requests/5/' + 'merge', query: [], accept: 'json' }),
      MergeRefusedError,
    );
    assert.equal(s.requests.length, 0);
  });
  it('does not follow a redirect', async () => {
    const other = await serve(ok);
    const s = await serve((_r, res) => {
      res.writeHead(302, { location: other.url + '/x' });
      res.end();
    });
    const t = new HttpsGitLabTransport({ tokens: new MemoryTokenStore({ gitlab: TOKEN }), baseUrl: s.url });
    await assert.rejects(t.send({ method: 'GET', path: 'user', query: [], accept: 'json' }), GitLabNetworkError);
    assert.equal(other.requests.length, 0);
  });
  it('times out', async () => {
    const s = await serve(() => undefined);
    const t = new HttpsGitLabTransport({
      tokens: new MemoryTokenStore({ gitlab: TOKEN }),
      baseUrl: s.url,
      timeoutMs: 100,
    });
    await assert.rejects(t.send({ method: 'GET', path: 'user', query: [], accept: 'json' }), GitLabNetworkError);
  });
  it('caps the response size', async () => {
    const s = await serve((_r, res) => {
      res.writeHead(200);
      res.end('x'.repeat(2048));
    });
    const t = new HttpsGitLabTransport({
      tokens: new MemoryTokenStore({ gitlab: TOKEN }),
      baseUrl: s.url,
      maxResponseBytes: 1024,
    });
    await assert.rejects(t.send({ method: 'GET', path: 'user', query: [], accept: 'json' }), GitLabResponseError);
  });
  it('resends once with a changed token after a 401', async () => {
    const s = await serve((r, res) => {
      res.writeHead(r.headers['private-token'] === TOKEN2 ? 200 : 401);
      res.end('{}');
    });
    const store = new MemoryTokenStore({ gitlab: TOKEN });
    const t = new HttpsGitLabTransport({ tokens: store, baseUrl: s.url });
    const first = await t.send({ method: 'GET', path: 'user', query: [], accept: 'json' });
    assert.equal(first.status, 401);
    await store.write('gitlab', TOKEN2);
    const second = await t.send({ method: 'GET', path: 'user', query: [], accept: 'json' });
    assert.equal(second.status, 200);
    assert.equal(s.requests.length, 3);
  });
  it('refuses a plain http base URL for a remote host', () => {
    assert.throws(() => new HttpsGitLabTransport({ tokens: new MemoryTokenStore(), baseUrl: 'http://gitlab.com' }));
  });
});

describe('splitApiPath', () => {
  it('splits the query into pairs', () => {
    assert.deepEqual(splitApiPath('projects/1/x?a=1&b=2'), {
      path: 'projects/1/x',
      query: [
        ['a', '1'],
        ['b', '2'],
      ],
    });
  });
  it('refuses paths that could leave the API', () => {
    for (const bad of ['https://h/x', '/x', 'a/../b', 'a//b', 'a b', 'a#b', '', 'a/%2e%2e/b', 'a\\b']) {
      assert.throws(() => splitApiPath(bad), InvalidApiPathError, bad);
    }
  });
});
