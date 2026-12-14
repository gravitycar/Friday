import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { runCommand } from '../src/exec.js';
import { gitHttpAuthEnv } from '../src/credentials/git-auth.js';
import { MemoryTokenStore } from '../src/credentials/tokens.js';
import { startLocalServer, type LocalServer } from './support/local-http.js';

const TOKEN = 'glpat-' + 'g'.repeat(20); // gitleaks:allow
const servers: LocalServer[] = [];
after(async () => {
  for (const s of servers) await s.close();
});

const pkt = (s: string): string => (s.length + 4).toString(16).padStart(4, '0') + s;
const SHA = '1'.repeat(40);

describe('git http auth env', () => {
  it('returns four keys with a Basic header scoped to the base URL', async () => {
    const env = await gitHttpAuthEnv(new MemoryTokenStore({ gitlab: TOKEN }));
    assert.deepEqual(Object.keys(env).sort(), [
      'GIT_CONFIG_COUNT',
      'GIT_CONFIG_KEY_0',
      'GIT_CONFIG_VALUE_0',
      'GIT_TERMINAL_PROMPT',
    ]);
    assert.equal(env['GIT_CONFIG_KEY_0'], 'http.https://gitlab.com/.extraHeader');
    const basic = env['GIT_CONFIG_VALUE_0']?.replace('Authorization: Basic ', '') ?? '';
    assert.equal(Buffer.from(basic, 'base64').toString(), `oauth2:${TOKEN}`);
  });

  it('fails with a missing-token error when the store is empty', async () => {
    await assert.rejects(gitHttpAuthEnv(new MemoryTokenStore()), /friday token setup gitlab/);
  });

  it('lets real git authenticate against a local server with the token off the command line', async () => {
    const expected = 'Basic ' + Buffer.from(`oauth2:${TOKEN}`).toString('base64');
    const s = await startLocalServer((req, res) => {
      if (req.headers.authorization !== expected) {
        res.writeHead(401, { 'www-authenticate': 'Basic realm="x"' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/x-git-upload-pack-advertisement' });
      res.end(pkt('# service=git-upload-pack\n') + '0000' + pkt(`${SHA} refs/heads/main\0 side-band-64k\n`) + '0000');
    });
    servers.push(s);
    const env = await gitHttpAuthEnv(new MemoryTokenStore({ gitlab: TOKEN }), `${s.url}/`);
    const args = ['ls-remote', `${s.url}/x.git`];
    const result = await runCommand('git', args, {
      env: { PATH: process.env['PATH'], HOME: process.env['HOME'], GIT_PROTOCOL: 'version=0', ...env },
      timeoutMs: 20_000,
    });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /refs\/heads\/main/);
    assert.ok(s.requests.length > 0);
    assert.ok(s.requests.every((r) => r.headers.authorization === expected));
    assert.ok(!args.join(' ').includes(TOKEN));
  });

  it('is refused by the server without the environment', async () => {
    const s = await startLocalServer((_r, res) => {
      res.writeHead(401);
      res.end();
    });
    servers.push(s);
    const result = await runCommand('git', ['ls-remote', `${s.url}/x.git`], {
      env: { PATH: process.env['PATH'], HOME: process.env['HOME'], GIT_TERMINAL_PROMPT: '0' },
      timeoutMs: 20_000,
    });
    assert.notEqual(result.code, 0);
  });
});
