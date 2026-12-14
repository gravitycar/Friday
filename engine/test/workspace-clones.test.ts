import assert from 'node:assert/strict';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, it } from 'node:test';
import { MemoryTokenStore, TokenMissingError } from '../src/credentials/tokens.js';
import { runCommandOk } from '../src/exec.js';
import { UnknownRepoError } from '../src/jobs/errors.js';
import { CloneManager } from '../src/workspace/clones.js';
import {
  CloneMismatchError,
  InvalidRefError,
  UnsafeRemoteError,
  UnsafeWorkPathError,
} from '../src/workspace/errors.js';
import { CLONE_CONFIG, runGit } from '../src/workspace/git.js';
import { PROJECT, TOKEN, makeRig, type Rig } from './support/workspace-rig.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(() => restoreRoot());

function listing(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      out.push(`${path.relative(dir, full)}:${e.isFile() ? fs.readFileSync(full, 'utf8') : ''}`);
      if (e.isDirectory()) walk(full);
    }
  };
  walk(dir);
  return out.sort();
}

async function config(gitDir: string, key: string): Promise<string> {
  return (await runGit(['--git-dir', gitDir, 'config', '--get', key])).trim();
}

function manager(rig: Rig, over: Partial<ConstructorParameters<typeof CloneManager>[0]> = {}): CloneManager {
  return new CloneManager({
    settings: () => rig.settings,
    tokens: new MemoryTokenStore({ gitlab: TOKEN }),
    remoteUrl: () => rig.remote.url(PROJECT),
    mutex: rig.mutex,
    ...over,
  });
}

describe('first use', () => {
  it('clones bare with every config key stored', async () => {
    const rig = await makeRig();
    const p = await rig.clones.ensureClone(PROJECT);
    assert.equal(p, fs.realpathSync(path.join(rig.root, 'work', 'clones', 'metarouter', 'ion.git')));
    assert.equal((await runGit(['--git-dir', p, 'rev-parse', '--is-bare-repository'])).trim(), 'true');
    for (const [k, v] of Object.entries(CLONE_CONFIG)) assert.equal(await config(p, k), v, k);
    assert.equal(await config(p, 'remote.origin.url'), rig.remote.url(PROJECT));
  });

  it('is idempotent and keeps what is already there', async () => {
    const rig = await makeRig();
    const first = await rig.clones.ensureClone(PROJECT);
    await runGit(['--git-dir', first, 'update-ref', 'refs/friday/keep', rig.baseSha]);
    assert.equal(await rig.clones.ensureClone(PROJECT), first);
    assert.equal(await rig.clones.withClone(PROJECT, (c) => c.revParse('refs/friday/keep')), rig.baseSha);
  });

  it('refuses a project that is not in the engine settings and makes no folder', async () => {
    const rig = await makeRig();
    await assert.rejects(rig.clones.ensureClone('other/repo'), UnknownRepoError);
    assert.equal(fs.existsSync(path.join(rig.root, 'work', 'clones')), false);
  });

  it('refuses dot segments in a configured project', async () => {
    const rig = await makeRig();
    rig.settings.repos.push({ project: 'metarouter/..', default_branch: 'master', test_only: false });
    rig.settings.repos.push({ project: 'metarouter/.', default_branch: 'master', test_only: false });
    assert.throws(() => rig.clones.clonePath('metarouter/..'), UnsafeWorkPathError);
    assert.throws(() => rig.clones.clonePath('metarouter/.'), UnsafeWorkPathError);
    await assert.rejects(rig.clones.ensureClone('metarouter/..'), UnsafeWorkPathError);
    assert.equal(fs.existsSync(path.join(rig.root, 'work', 'clones')), false);
  });

  it('fetches no tags and leaves submodule data out', async () => {
    const rig = await makeRig();
    await rig.git(['tag', 'v1']);
    const p = await rig.clones.ensureClone(PROJECT);
    assert.equal((await runGit(['--git-dir', p, 'for-each-ref', 'refs/tags'])).trim(), '');
    await rig.clones.withClone(PROJECT, async (c) => {
      await c.fetch(['+refs/heads/master:refs/remotes/origin/master']);
      assert.equal(await c.git(['for-each-ref', 'refs/tags']), '');
    });
  });
});

describe('an existing clone', () => {
  it('puts a changed config key back', async () => {
    const rig = await makeRig();
    const p = await rig.clones.ensureClone(PROJECT);
    await runGit(['--git-dir', p, 'config', 'core.hooksPath', '/tmp/evil']);
    await runGit(['--git-dir', p, 'config', 'core.symlinks', 'true']);
    await rig.clones.ensureClone(PROJECT);
    assert.equal(await config(p, 'core.hooksPath'), '/dev/null');
    assert.equal(await config(p, 'core.symlinks'), 'false');
  });

  it('refuses a clone with another origin and deletes nothing', async () => {
    const rig = await makeRig();
    const p = await rig.clones.ensureClone(PROJECT);
    fs.writeFileSync(path.join(p, 'sentinel.txt'), 'keep');
    const before = listing(p);
    const other = manager(rig, { remoteUrl: () => 'file:///somewhere/else' });
    await assert.rejects(other.ensureClone(PROJECT), (e) => {
      assert.ok(e instanceof CloneMismatchError);
      assert.equal(e.clonePath, path.join(rig.root, 'work', 'clones', 'metarouter', 'ion.git'));
      assert.match(e.message, /Nothing was changed/);
      return true;
    });
    assert.deepEqual(listing(p), before);
  });

  it('refuses a clone whose repository is not bare and deletes nothing', async () => {
    const rig = await makeRig();
    const p = await rig.clones.ensureClone(PROJECT);
    await runGit(['--git-dir', p, 'config', 'core.bare', 'false']);
    const before = listing(p);
    await assert.rejects(rig.clones.ensureClone(PROJECT), (e) => {
      assert.ok(e instanceof CloneMismatchError);
      assert.match(e.message, /not a bare repository/);
      return true;
    });
    assert.deepEqual(listing(p), before);
  });

  it('fails on a working-tree repository at the clone path and deletes nothing', async () => {
    const rig = await makeRig();
    const target = rig.clones.clonePath(PROJECT);
    fs.mkdirSync(target, { recursive: true });
    await runGit(['init', '--quiet', target]);
    fs.writeFileSync(path.join(target, 'mikes-work.txt'), 'precious');
    const before = listing(target);
    await assert.rejects(rig.clones.ensureClone(PROJECT));
    await assert.rejects(rig.clones.withClone(PROJECT, () => Promise.resolve()));
    assert.deepEqual(listing(target), before);
  });

  it('fails on a folder that is not a repository and deletes nothing', async () => {
    const rig = await makeRig();
    const target = rig.clones.clonePath(PROJECT);
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'notes.txt'), 'mine');
    const before = listing(target);
    await assert.rejects(rig.clones.ensureClone(PROJECT));
    assert.deepEqual(listing(target), before);
  });

  it('refuses a symlink at the clone path and at the clones root', async () => {
    const rig = await makeRig();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-outside-'));
    const target = rig.clones.clonePath(PROJECT);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.symlinkSync(outside, target);
    await assert.rejects(rig.clones.ensureClone(PROJECT), UnsafeWorkPathError);
    assert.deepEqual(fs.readdirSync(outside), []);

    const rig2 = await makeRig();
    const clonesRoot = path.join(rig2.root, 'work', 'clones');
    fs.mkdirSync(path.dirname(clonesRoot), { recursive: true });
    fs.symlinkSync(outside, clonesRoot);
    await assert.rejects(rig2.clones.ensureClone(PROJECT), UnsafeWorkPathError);
    assert.deepEqual(fs.readdirSync(outside), []);
  });
});

describe('a crash leftover', () => {
  it('removes a partial folder and clones again', async () => {
    const rig = await makeRig();
    const target = rig.clones.clonePath(PROJECT);
    const partial = `${target}.partial-ab12cd34`;
    fs.mkdirSync(partial, { recursive: true });
    fs.writeFileSync(path.join(partial, 'junk'), 'x');
    const p = await rig.clones.ensureClone(PROJECT);
    assert.equal(fs.existsSync(partial), false);
    assert.equal((await runGit(['--git-dir', p, 'rev-parse', '--is-bare-repository'])).trim(), 'true');
  });

  it('leaves no partial folder and no clone when the remote is missing', async () => {
    const rig = await makeRig();
    const broken = manager(rig, { remoteUrl: () => `file://${rig.root}/no-such-remote` });
    await assert.rejects(broken.ensureClone(PROJECT));
    const parent = path.join(rig.root, 'work', 'clones', 'metarouter');
    assert.deepEqual(fs.readdirSync(parent), []);
  });
});

describe('remote schemes', () => {
  const bad = [
    ['ssh', 'ssh://git@gitlab.com/metarouter/ion.git'],
    ['plain http', 'http://gitlab.com/metarouter/ion.git'],
    ['user info', 'https://oauth2:secret@gitlab.com/metarouter/ion.git'],
    ['not a URL', 'metarouter/ion'],
  ] as const;
  for (const [name, url] of bad) {
    it(`refuses ${name}`, async () => {
      const rig = await makeRig();
      const m = manager(rig, { remoteUrl: () => url });
      await assert.rejects(m.ensureClone(PROJECT), UnsafeRemoteError);
      assert.equal(fs.existsSync(path.join(rig.root, 'work', 'clones')), false);
    });
  }
});

describe('the clone handle', () => {
  it('fetches into the friday and origin namespaces and reads refs back', async () => {
    const rig = await makeRig();
    const sha = await rig.addMr(3, { 'a.txt': 'a' });
    await rig.clones.withClone(PROJECT, async (c) => {
      await c.fetch([
        '+refs/merge-requests/3/head:refs/friday/tasks/x',
        '+refs/heads/master:refs/remotes/origin/master',
      ]);
      assert.equal(await c.revParse('refs/friday/tasks/x'), sha);
      assert.equal(await c.revParse('refs/remotes/origin/master'), rig.baseSha);
      assert.equal(await c.revParse('refs/friday/tasks/missing'), null);
      assert.equal(await c.hasCommit(sha), true);
    });
  });

  it('answers false for a well-formed commit id that the clone does not have', async () => {
    const rig = await makeRig();
    await rig.clones.withClone(PROJECT, async (c) => {
      assert.equal(await c.hasCommit('0'.repeat(40)), false);
      assert.equal(await c.hasCommit('ab'.repeat(20)), false);
    });
  });

  const badSpecs = [
    '+refs/heads/:refs/friday/x',
    'refs/heads/a:refs/heads/b',
    '+refs/heads/a:refs/friday/../x',
    '+refs/heads/*:refs/friday/*',
    '-refs/heads/a:refs/friday/x',
    '+-refs/heads/a:refs/friday/x',
    '+refs/heads/a:refs/friday/x y',
    '+refs/heads/a',
  ];
  for (const spec of badSpecs) {
    it(`refuses the refspec ${JSON.stringify(spec)}`, async () => {
      const rig = await makeRig();
      await rig.clones.withClone(PROJECT, async (c) => {
        await assert.rejects(c.fetch([spec]), InvalidRefError);
      });
    });
  }

  it('refuses a bad ref or commit id in revParse and hasCommit', async () => {
    const rig = await makeRig();
    await rig.clones.withClone(PROJECT, async (c) => {
      await assert.rejects(c.revParse('--all'), InvalidRefError);
      await assert.rejects(c.revParse('a..b'), InvalidRefError);
      await assert.rejects(c.hasCommit('HEAD'), InvalidRefError);
      await assert.rejects(c.hasCommit('--help'), InvalidRefError);
    });
  });

  it('serializes two calls on one project', async () => {
    const rig = await makeRig();
    const log: string[] = [];
    const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
    await Promise.all([
      rig.clones.withClone(PROJECT, async () => {
        log.push('a-start');
        await sleep(40);
        log.push('a-end');
      }),
      rig.clones.withClone(PROJECT, () => {
        log.push('b-start');
        log.push('b-end');
        return Promise.resolve();
      }),
      rig.clones.ensureClone(PROJECT).then(() => log.push('c-done')),
    ]);
    assert.deepEqual(log, ['a-start', 'a-end', 'b-start', 'b-end', 'c-done']);
  });

  it('lists only configured projects that have a clone on disk', async () => {
    const rig = await makeRig();
    assert.deepEqual(rig.clones.projects(), []);
    await rig.clones.ensureClone(PROJECT);
    assert.deepEqual(rig.clones.projects(), [PROJECT]);
  });
});

describe('the token', () => {
  it('reaches the server in a Basic header and stays out of the clone', async () => {
    const rig = await makeRig();
    const key = path.join(rig.root, 'k.pem');
    const cert = path.join(rig.root, 'c.pem');
    await runCommandOk('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
      '-subj', '/CN=127.0.0.1', '-days', '1', '-addext', 'subjectAltName=IP:127.0.0.1',
    ]); // prettier-ignore
    const seen: (string | undefined)[] = [];
    const pkt = (s: string): string => (s.length + 4).toString(16).padStart(4, '0') + s;
    const expected = 'Basic ' + Buffer.from(`oauth2:${TOKEN}`).toString('base64');
    const server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (req, res) => {
      seen.push(req.headers.authorization);
      if (req.headers.authorization !== expected) {
        res.writeHead(401, { 'www-authenticate': 'Basic realm="x"' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/x-git-upload-pack-advertisement' });
      res.end(
        pkt('# service=git-upload-pack\n') +
          '0000' +
          pkt(`${rig.baseSha} refs/heads/master\0 side-band-64k\n`) +
          '0000',
      );
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const url = `https://127.0.0.1:${(server.address() as AddressInfo).port}/${PROJECT}.git`;
      const gitDir = await rig.clones.ensureClone(PROJECT);
      await runGit(['--git-dir', gitDir, 'config', 'remote.origin.url', url]);
      const m = manager(rig, { remoteUrl: () => url });
      const out = await m.withClone(PROJECT, (c) =>
        c.git(['ls-remote', 'origin'], { auth: true, config: { 'http.sslVerify': 'false', 'protocol.version': '0' } }),
      );
      assert.match(out, /refs\/heads\/master/);
      assert.ok(seen.length > 0);
      assert.ok(seen.every((h) => h === expected || h === undefined));
      assert.ok(seen.includes(expected));
      for (const line of listing(gitDir)) assert.ok(!line.includes(TOKEN), line);
      assert.ok(!url.includes(TOKEN));

      const local = rig.remote.dir;
      await assert.rejects(
        m.withClone(PROJECT, (c) => c.git(['ls-remote', local])),
        /not allowed/,
      );
      const allowed = await m.withClone(PROJECT, (c) =>
        c.git(['ls-remote', local], { config: { 'protocol.file.allow': 'always' } }),
      );
      assert.match(allowed, /refs\/heads\/master/);

      const noAuth = await m
        .withClone(PROJECT, (c) =>
          c.git(['ls-remote', 'origin'], { config: { 'http.sslVerify': 'false', 'protocol.version': '0' } }),
        )
        .then(
          () => 'ok',
          () => 'refused',
        );
      assert.equal(noAuth, 'refused');
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });

  it('fails with a missing-token error when auth is asked for and the store is empty', async () => {
    const rig = await makeRig();
    const url = 'https://127.0.0.1:1/x.git';
    const gitDir = await rig.clones.ensureClone(PROJECT);
    await runGit(['--git-dir', gitDir, 'config', 'remote.origin.url', url]);
    const m = manager(rig, { remoteUrl: () => url, tokens: new MemoryTokenStore() });
    await assert.rejects(
      m.withClone(PROJECT, (c) => c.fetch(['+refs/heads/master:refs/remotes/origin/master'])),
      TokenMissingError,
    );
  });

  it('is not read at all for a local file remote', async () => {
    const rig = await makeRig();
    const m = manager(rig, { tokens: new MemoryTokenStore() });
    await m.withClone(PROJECT, (c) => c.fetch(['+refs/heads/master:refs/remotes/origin/master']));
  });
});

describe('clone path symlinks', () => {
  it('refuses a symlink at a middle segment of a deeper project path', async () => {
    const rig = await makeRig();
    rig.settings.repos.push({ project: 'grp/sub/proj', default_branch: 'master', test_only: false });
    const clonesRoot = path.join(rig.root, 'work', 'clones');
    fs.mkdirSync(clonesRoot, { recursive: true });
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-outside-'));
    fs.symlinkSync(outside, path.join(clonesRoot, 'grp'));
    await assert.rejects(rig.clones.ensureClone('grp/sub/proj'), UnsafeWorkPathError);
    assert.deepEqual(fs.readdirSync(outside), []);
  });
});
