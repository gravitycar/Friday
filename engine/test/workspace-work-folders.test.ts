import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { UnknownRepoError } from '../src/jobs/errors.js';
import { buildProfileRules } from '../src/permissions/profiles.js';
import {
  FolderInUseError,
  InvalidHandleError,
  InvalidRefError,
  MrHeadMovedError,
  UnsafeWorkPathError,
  WorktreeDirtyError,
} from '../src/workspace/errors.js';
import { runCommand } from '../src/exec.js';
import { runGit } from '../src/workspace/git.js';
import { KeyedMutex } from '../src/workspace/mutex.js';
import { WorkFolders } from '../src/workspace/work-folders.js';
import { PROJECT, handle, makeRig } from './support/workspace-rig.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(() => restoreRoot());

const MR = { project: PROJECT, iid: 7 };
const H = handle(0);

const wt = (dir: string, ...args: string[]): Promise<string> => runGit(['-C', dir, ...args]);

describe('review worktrees', () => {
  it('checks out the MR head that exists only on the merge-request ref', async () => {
    const rig = await makeRig();
    const sha = await rig.addMr(7, { 'src/app.txt': 'mr\n' });
    const folder = await rig.folders.prepareMrWorktree(H, MR);
    assert.equal(folder.kind, 'worktree');
    assert.equal(folder.headSha, sha);
    assert.equal(folder.targetSha, rig.baseSha);
    assert.equal(folder.targetBranch, 'master');
    assert.equal(folder.project, PROJECT);
    assert.equal(folder.iid, 7);
    assert.equal(folder.path, fs.realpathSync(path.join(rig.root, 'work', 'worktrees', H)));
    assert.equal((await wt(folder.path, 'rev-parse', 'HEAD')).trim(), sha);
    assert.equal((await wt(folder.path, 'status', '--porcelain')).trim(), '');
    assert.equal(fs.readFileSync(path.join(folder.path, 'src', 'app.txt'), 'utf8'), 'mr\n');
    const exists = await rig.clones.withClone(PROJECT, (c) => c.revParse('refs/remotes/origin/master'));
    assert.equal(exists, rig.baseSha);
    assert.equal(await rig.clones.withClone(PROJECT, (c) => c.revParse(`refs/friday/tasks/${H}`)), sha);
  });

  it('checks a symlink in the MR out as a plain file and stays clean', async () => {
    const rig = await makeRig();
    await rig.addMr(7, { 'a.txt': 'a' }, { symlinks: { link: '/home/mike/.ssh/id_rsa' } });
    const folder = await rig.folders.prepareMrWorktree(H, MR);
    const link = path.join(folder.path, 'link');
    const stat = fs.lstatSync(link);
    assert.equal(stat.isSymbolicLink(), false);
    assert.equal(stat.isFile(), true);
    assert.equal(fs.readFileSync(link, 'utf8'), '/home/mike/.ssh/id_rsa');
    assert.equal((await wt(folder.path, 'status', '--porcelain')).trim(), '');
  });

  it('refuses when the caller expected another head and makes no folder', async () => {
    const rig = await makeRig();
    const sha = await rig.addMr(7, { 'a.txt': 'a' });
    await assert.rejects(rig.folders.prepareMrWorktree(H, MR, { expectedHeadSha: 'f'.repeat(40) }), (e) => {
      assert.ok(e instanceof MrHeadMovedError);
      assert.equal(e.expected, 'f'.repeat(40));
      assert.equal(e.actual, sha);
      return true;
    });
    assert.equal(fs.existsSync(path.join(rig.root, 'work', 'worktrees', H)), false);
    assert.equal(rig.fake.calls.length, 1);
    const ok = await rig.folders.prepareMrWorktree(H, MR, { expectedHeadSha: sha });
    assert.equal(ok.headSha, sha);
  });

  it('refuses when a push lands between the API read and the fetch', async () => {
    const rig = await makeRig();
    const sha = await rig.addMr(7, { 'a.txt': 'a' });
    rig.api.set(7, { sha: 'e'.repeat(40), target_branch: 'master' });
    await assert.rejects(rig.folders.prepareMrWorktree(H, MR), (e) => {
      assert.ok(e instanceof MrHeadMovedError);
      assert.equal(e.expected, 'e'.repeat(40));
      assert.equal(e.actual, sha);
      return true;
    });
    assert.equal(fs.existsSync(path.join(rig.root, 'work', 'worktrees', H)), false);
  });

  it('reuses the folder when the head has moved', async () => {
    const rig = await makeRig();
    const first = await rig.addMr(7, { 'a.txt': 'one\n' });
    const a = await rig.folders.prepareMrWorktree(H, MR);
    assert.equal(a.headSha, first);
    const second = await rig.addMr(7, { 'a.txt': 'two\n' });
    assert.notEqual(second, first);
    const b = await rig.folders.prepareMrWorktree(H, MR);
    assert.equal(b.path, a.path);
    assert.equal(b.headSha, second);
    assert.equal((await wt(b.path, 'rev-parse', 'HEAD')).trim(), second);
    assert.equal(fs.readFileSync(path.join(b.path, 'a.txt'), 'utf8'), 'two\n');
    const list = await rig.clones.withClone(PROJECT, (c) => c.git(['worktree', 'list', '--porcelain']));
    assert.equal(list.split('\n').filter((l) => l.startsWith('worktree ')).length, 2);
  });

  it('is idempotent when the head has not moved', async () => {
    const rig = await makeRig();
    await rig.addMr(7, { 'a.txt': 'one\n' });
    const a = await rig.folders.prepareMrWorktree(H, MR);
    const b = await rig.folders.prepareMrWorktree(H, MR);
    assert.deepEqual(b, a);
  });

  it('keeps a local edit and refuses to refresh over it', async () => {
    const rig = await makeRig();
    await rig.addMr(7, { 'a.txt': 'one\n' });
    const a = await rig.folders.prepareMrWorktree(H, MR);
    fs.writeFileSync(path.join(a.path, 'a.txt'), 'mikes edit\n');
    await rig.addMr(7, { 'a.txt': 'two\n' });
    await assert.rejects(rig.folders.prepareMrWorktree(H, MR), (e) => {
      assert.ok(e instanceof WorktreeDirtyError);
      assert.match(e.status, /a\.txt/);
      return true;
    });
    assert.equal(fs.readFileSync(path.join(a.path, 'a.txt'), 'utf8'), 'mikes edit\n');
  });

  it('keeps an untracked file too', async () => {
    const rig = await makeRig();
    await rig.addMr(7, { 'a.txt': 'one\n' });
    const a = await rig.folders.prepareMrWorktree(H, MR);
    fs.writeFileSync(path.join(a.path, 'notes.md'), 'x');
    await assert.rejects(rig.folders.prepareMrWorktree(H, MR), WorktreeDirtyError);
    assert.ok(fs.existsSync(path.join(a.path, 'notes.md')));
  });

  it('replaces an unregistered folder at the worktree path', async () => {
    const rig = await makeRig();
    const sha = await rig.addMr(7, { 'a.txt': 'one\n' });
    await rig.folders.init();
    const stale = path.join(rig.root, 'work', 'worktrees', H);
    fs.mkdirSync(stale);
    fs.writeFileSync(path.join(stale, 'junk.txt'), 'x');
    const f = await rig.folders.prepareMrWorktree(H, MR);
    assert.equal(fs.existsSync(path.join(f.path, 'junk.txt')), false);
    assert.equal((await wt(f.path, 'rev-parse', 'HEAD')).trim(), sha);
    const list = await rig.clones.withClone(PROJECT, (c) => c.git(['worktree', 'list', '--porcelain']));
    assert.ok(list.includes(f.path));
  });

  it('recovers when the folder was deleted behind git back', async () => {
    const rig = await makeRig();
    const sha = await rig.addMr(7, { 'a.txt': 'one\n' });
    const a = await rig.folders.prepareMrWorktree(H, MR);
    fs.rmSync(a.path, { recursive: true });
    const b = await rig.folders.prepareMrWorktree(H, MR);
    assert.equal((await wt(b.path, 'rev-parse', 'HEAD')).trim(), sha);
  });

  for (const target of ['-x', '--upload-pack=x', 'a..b', 'a b', 'x.lock', '']) {
    it(`refuses the target branch ${JSON.stringify(target)}`, async () => {
      const rig = await makeRig();
      const sha = await rig.addMr(7, { 'a.txt': 'one\n' });
      rig.api.set(7, { sha, target_branch: target });
      await assert.rejects(rig.folders.prepareMrWorktree(H, MR), (e) => {
        assert.ok(e instanceof InvalidRefError || (e instanceof Error && e.name === 'CommandFailedError'));
        return true;
      });
      assert.equal(fs.existsSync(path.join(rig.root, 'work', 'worktrees', H)), false);
    });
  }

  it('refuses a dash target branch with the ref error before any git runs', async () => {
    const rig = await makeRig();
    const sha = await rig.addMr(7, { 'a.txt': 'one\n' });
    rig.api.set(7, { sha, target_branch: '-x' });
    await assert.rejects(rig.folders.prepareMrWorktree(H, MR), InvalidRefError);
  });

  it('uses a target branch other than master', async () => {
    const rig = await makeRig();
    await rig.remote.commit({ 'rel.txt': 'r' }, { branch: 'release/1.0' });
    const targetSha = (await rig.git(['rev-parse', 'release/1.0'])).trim();
    const sha = await rig.addMr(7, { 'a.txt': 'one\n' });
    rig.api.set(7, { sha, target_branch: 'release/1.0' });
    const f = await rig.folders.prepareMrWorktree(H, MR);
    assert.equal(f.targetBranch, 'release/1.0');
    assert.equal(f.targetSha, targetSha);
  });
});

describe('preparing a folder for a task', () => {
  it('makes an empty scratch folder when there is no MR', async () => {
    const rig = await makeRig();
    const f = await rig.folders.prepareFor(H, null);
    assert.equal(f.kind, 'scratch');
    assert.equal(f.path, fs.realpathSync(path.join(rig.root, 'work', 'scratch', H)));
    assert.deepEqual(fs.readdirSync(f.path), []);
    assert.equal(rig.fake.calls.length, 0);
  });

  it('keeps what is in an existing scratch folder', async () => {
    const rig = await makeRig();
    const f = await rig.folders.prepareScratch(H);
    fs.writeFileSync(path.join(f.path, 'note'), 'x');
    await rig.folders.prepareScratch(H);
    assert.deepEqual(fs.readdirSync(f.path), ['note']);
  });

  it('makes a worktree when the task has an MR', async () => {
    const rig = await makeRig();
    await rig.addMr(7, { 'a.txt': 'a' });
    const f = await rig.folders.prepareFor(H, MR);
    assert.equal(f.kind, 'worktree');
    assert.ok(f.path.includes(`${path.sep}worktrees${path.sep}`));
  });

  it('fails with an unknown-repo error for an MR in another project and makes nothing', async () => {
    const rig = await makeRig();
    await assert.rejects(rig.folders.prepareFor(H, { project: 'other/repo', iid: 1 }), UnknownRepoError);
    assert.equal(fs.existsSync(path.join(rig.root, 'work', 'clones')), false);
    assert.deepEqual(fs.readdirSync(path.join(rig.root, 'work', 'worktrees')), []);
  });

  for (const bad of [
    '1234',
    'tk_../../x',
    'tk_abc',
    '',
    'TK_aaaaaaaaaaaaaaaa',
    `${handle(0)}x`,
    'tk_aaaaaaaaaaaaaaa1',
  ]) {
    it(`refuses the handle ${JSON.stringify(bad)} everywhere`, async () => {
      const rig = await makeRig();
      await assert.rejects(rig.folders.prepareScratch(bad), InvalidHandleError);
      await assert.rejects(rig.folders.prepareMrWorktree(bad, MR), InvalidHandleError);
      await assert.rejects(rig.folders.prepareFor(bad, null), InvalidHandleError);
      await assert.rejects(rig.folders.remove(bad), InvalidHandleError);
      assert.throws(() => rig.folders.lease(bad), InvalidHandleError);
      assert.equal(rig.fake.calls.length, 0);
    });
  }

  it('gives a path the permission profile accepts', async () => {
    const rig = await makeRig();
    await rig.addMr(7, { 'a.txt': 'a' });
    const f = await rig.folders.prepareMrWorktree(H, MR);
    const rules = buildProfileRules(
      {
        profile: 'mac-reader',
        workDir: f.path,
        readRoots: [],
        commandLines: [],
        values: {},
        home: os.homedir(),
        defaultBranch: 'master',
      },
      [],
    );
    assert.ok(rules.allow.includes(`Read(//${f.path.slice(1)}/**)`));
  });
});

describe('init', () => {
  it('creates the folders with owner-only access and checks git', async () => {
    const rig = await makeRig();
    await rig.folders.init();
    for (const d of ['worktrees', 'scratch']) {
      const stat = fs.statSync(path.join(rig.root, 'work', d));
      assert.equal(stat.mode & 0o777, 0o700);
    }
  });

  it('refuses a work root that is a symlink', async () => {
    const rig = await makeRig();
    const real = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-real-'));
    const link = path.join(rig.root, 'linked');
    fs.symlinkSync(real, link);
    const f = new WorkFolders({ clones: rig.clones, gitlab: rig.folders['gitlab'], root: link });
    await assert.rejects(f.init(), UnsafeWorkPathError);
    assert.deepEqual(fs.readdirSync(real), []);
  });

  it('refuses a symlinked worktrees folder', async () => {
    const rig = await makeRig();
    const real = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-real-'));
    const work = path.join(rig.root, 'work');
    fs.mkdirSync(work, { recursive: true });
    fs.symlinkSync(real, path.join(work, 'worktrees'));
    await assert.rejects(rig.folders.init(), UnsafeWorkPathError);
  });

  it('refuses a work root with an unsafe character', async () => {
    const rig = await makeRig();
    const f = new WorkFolders({ clones: rig.clones, gitlab: rig.folders['gitlab'], root: path.join(rig.root, 'a b') });
    await assert.rejects(f.init(), UnsafeWorkPathError);
  });
});

describe('leases', () => {
  it('refuses a second lease until the first is released', async () => {
    const rig = await makeRig();
    const a = rig.folders.lease(H);
    assert.throws(() => rig.folders.lease(H), FolderInUseError);
    a.release();
    const b = rig.folders.lease(H);
    assert.equal(b.handle, H);
  });

  it('does not let a stale release free a newer lease', async () => {
    const rig = await makeRig();
    const a = rig.folders.lease(H);
    a.release();
    rig.folders.lease(H);
    a.release();
    assert.throws(() => rig.folders.lease(H), FolderInUseError);
  });

  it('leases different handles independently', async () => {
    const rig = await makeRig();
    rig.folders.lease(handle(0));
    rig.folders.lease(handle(1));
  });
});

describe('remove and exists', () => {
  it('removes a worktree, its registration and its task ref', async () => {
    const rig = await makeRig();
    await rig.addMr(7, { 'a.txt': 'a' });
    const f = await rig.folders.prepareMrWorktree(H, MR);
    assert.equal(await rig.folders.remove(H), true);
    assert.equal(fs.existsSync(f.path), false);
    const list = await rig.clones.withClone(PROJECT, (c) => c.git(['worktree', 'list', '--porcelain']));
    assert.ok(!list.includes(f.path));
    assert.equal(await rig.clones.withClone(PROJECT, (c) => c.revParse(`refs/friday/tasks/${H}`)), null);
  });

  it('removes a scratch folder and reports false when nothing is there', async () => {
    const rig = await makeRig();
    const f = await rig.folders.prepareScratch(H);
    fs.writeFileSync(path.join(f.path, 'x'), 'x');
    assert.equal(await rig.folders.remove(H), true);
    assert.equal(fs.existsSync(f.path), false);
    assert.equal(await rig.folders.remove(H), false);
  });

  it('removes a worktree that has local edits', async () => {
    const rig = await makeRig();
    await rig.addMr(7, { 'a.txt': 'a' });
    const f = await rig.folders.prepareMrWorktree(H, MR);
    fs.writeFileSync(path.join(f.path, 'a.txt'), 'edited');
    assert.equal(await rig.folders.remove(H), true);
    assert.equal(fs.existsSync(f.path), false);
  });

  it('refuses to remove a leased folder', async () => {
    const rig = await makeRig();
    const f = await rig.folders.prepareScratch(H);
    const lease = rig.folders.lease(H);
    await assert.rejects(rig.folders.remove(H), FolderInUseError);
    assert.ok(fs.existsSync(f.path));
    lease.release();
    assert.equal(await rig.folders.remove(H), true);
  });

  it('removes a folder whose gitdir points outside the clones root without touching that place', async () => {
    const rig = await makeRig();
    await rig.folders.init();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-outside-'));
    fs.mkdirSync(path.join(outside, 'worktrees', 'x'), { recursive: true });
    fs.writeFileSync(path.join(outside, 'worktrees', 'x', 'keep'), 'k');
    const dir = path.join(rig.root, 'work', 'worktrees', H);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, '.git'), `gitdir: ${path.join(outside, 'worktrees', 'x')}\n`);
    assert.equal(await rig.folders.remove(H), true);
    assert.equal(fs.existsSync(dir), false);
    assert.ok(fs.existsSync(path.join(outside, 'worktrees', 'x', 'keep')));
  });

  it('reports a prepared folder, a removed one and outside paths in exists', async () => {
    const rig = await makeRig();
    await rig.addMr(7, { 'a.txt': 'a' });
    const f = await rig.folders.prepareMrWorktree(H, MR);
    assert.equal(await rig.folders.exists(f.path), true);
    assert.equal(await rig.folders.exists(path.join(f.path, 'a.txt')), false);
    assert.equal(await rig.folders.exists('/etc'), false);
    assert.equal(await rig.folders.exists(path.join(rig.root, 'work')), false);
    const link = path.join(rig.root, 'work', 'scratch', handle(1));
    await rig.folders.init();
    fs.symlinkSync('/etc', link);
    assert.equal(await rig.folders.exists(link), false);
    await rig.folders.remove(H);
    assert.equal(await rig.folders.exists(f.path), false);
  });
});

describe('lock order', () => {
  class SpyMutex extends KeyedMutex {
    readonly held: string[] = [];
    readonly violations: string[] = [];
    private readonly als = new AsyncLocalStorage<string[]>();
    override run<T>(key: string, fn: () => Promise<T>): Promise<T> {
      const outer = this.als.getStore() ?? [];
      if (key.startsWith('task:') && outer.some((k) => k.startsWith('clone:'))) {
        this.violations.push(`${key} requested under ${outer.join(' > ')}`);
      }
      return super.run(key, async () => {
        this.held.push(`start ${key}`);
        try {
          return await this.als.run([...outer, key], fn);
        } finally {
          this.held.push(`end ${key}`);
        }
      });
    }
  }

  it('takes the task lock before the clone lock when preparing', async () => {
    const spy = new SpyMutex();
    const rig = await makeRig({ mutex: spy });
    await rig.addMr(7, { 'a.txt': 'a' });
    await rig.folders.prepareMrWorktree(H, MR);
    assert.deepEqual(spy.held, [`start task:${H}`, `start clone:${PROJECT}`, `end clone:${PROJECT}`, `end task:${H}`]);
  });

  it('takes the task lock before the clone lock when removing', async () => {
    const spy = new SpyMutex();
    const rig = await makeRig({ mutex: spy });
    await rig.addMr(7, { 'a.txt': 'a' });
    await rig.folders.prepareMrWorktree(H, MR);
    spy.held.length = 0;
    await rig.folders.remove(H);
    assert.deepEqual(spy.held, [`start task:${H}`, `start clone:${PROJECT}`, `end clone:${PROJECT}`, `end task:${H}`]);
  });

  it('never holds a clone lock while waiting for a task lock', async () => {
    const spy = new SpyMutex();
    const rig = await makeRig({ mutex: spy });
    await rig.addMr(7, { 'a.txt': 'a' });
    await rig.addMr(8, { 'b.txt': 'b' });
    const hs = [handle(0), handle(1), handle(2)];
    const out = await Promise.race([
      Promise.all([
        rig.folders.prepareMrWorktree(hs[0] as string, MR),
        rig.folders.prepareMrWorktree(hs[1] as string, { project: PROJECT, iid: 8 }),
        rig.folders.prepareScratch(hs[2] as string),
        rig.folders.sweep(() => undefined),
        rig.folders.remove(hs[0] as string),
      ]),
      new Promise<string>((r) => setTimeout(() => r('deadlock'), 60_000)),
    ]);
    assert.notEqual(out, 'deadlock');
    assert.deepEqual(spy.violations, []);
  });

  it('keeps two prepares of one clone from overlapping in git', async () => {
    const rig = await makeRig();
    await rig.addMr(7, { 'a.txt': 'a' });
    const results = await Promise.all([
      rig.folders.prepareMrWorktree(handle(0), MR),
      rig.folders.prepareMrWorktree(handle(1), MR),
      rig.folders.prepareMrWorktree(handle(2), MR),
    ]);
    assert.equal(new Set(results.map((r) => r.path)).size, 3);
    assert.equal(new Set(results.map((r) => r.headSha)).size, 1);
  });
});

describe('a hostile MR', () => {
  it('cannot run code, point a file at a secret or pull a submodule through the engine git', async () => {
    const rig = await makeRig();
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-home-')));
    const filterMarker = path.join(home, 'filter-ran');
    const hookMarker = path.join(home, 'hook-ran');
    fs.mkdirSync(path.join(home, 'hooks'));
    fs.writeFileSync(path.join(home, 'hooks', 'post-checkout'), `#!/bin/sh\ntouch ${hookMarker}\n`, { mode: 0o755 });
    fs.writeFileSync(
      path.join(home, '.gitconfig'),
      `[filter "lfs"]\n\tsmudge = touch ${filterMarker} && cat\n[diff "evil"]\n\ttextconv = touch ${filterMarker}\n[core]\n\thooksPath = ${path.join(home, 'hooks')}\n`,
    );
    const first = await rig.remote.commit(
      {
        '.gitattributes': '* filter=lfs diff=evil\n',
        '.gitmodules': '[submodule "sub"]\n\tpath = sub\n\turl = file:///nonexistent/sub\n',
        '.claude/settings.json': '{"hooks":{}}\n',
        'a.txt': 'a\n',
      },
      { branch: 'mr-7', symlinks: { link: path.join(home, '.ssh', 'id_rsa') } },
    );
    await rig.git(['update-index', '--add', '--cacheinfo', `160000,${first},sub`]);
    await rig.git(['-c', 'user.name=T', '-c', 'user.email=t@e.com', 'commit', '--quiet', '-m', 'sub']);
    const withLink = (await rig.git(['rev-parse', 'HEAD'])).trim();
    await rig.remote.setMrHead(7, withLink);
    await rig.git(['checkout', '--quiet', 'master']);
    await rig.git(['branch', '-D', 'mr-7']);
    rig.api.set(7, { sha: withLink, target_branch: 'master' });

    const control = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-control-'));
    const ctl = await runCommand(
      'git',
      ['clone', '--quiet', '-c', 'protocol.file.allow=always', '--no-checkout', rig.remote.dir, `${control}/c`],
      { env: { PATH: process.env['PATH'], HOME: home } },
    );
    assert.equal(ctl.code, 0, ctl.stderr);
    const env = { PATH: process.env['PATH'], HOME: home };
    const fetched = await runCommand(
      'git',
      [
        '-C',
        `${control}/c`,
        '-c',
        'protocol.file.allow=always',
        'fetch',
        '--quiet',
        'origin',
        'refs/merge-requests/7/head',
      ],
      { env },
    );
    assert.equal(fetched.code, 0, fetched.stderr);
    const co = await runCommand('git', ['-C', `${control}/c`, 'checkout', '--quiet', withLink], { env });
    assert.equal(co.code, 0, co.stderr);
    assert.ok(fs.existsSync(filterMarker), 'the control run should trigger the filter');
    assert.ok(fs.existsSync(hookMarker), 'the control run should trigger the hook');
    fs.rmSync(filterMarker);
    fs.rmSync(hookMarker);

    const savedHome = process.env['HOME'];
    process.env['HOME'] = home;
    try {
      const f = await rig.folders.prepareMrWorktree(H, MR);
      assert.equal(f.headSha, withLink);
      assert.equal(fs.existsSync(filterMarker), false);
      assert.equal(fs.existsSync(hookMarker), false);
      assert.equal(fs.lstatSync(path.join(f.path, 'link')).isFile(), true);
      assert.equal(fs.readFileSync(path.join(f.path, 'a.txt'), 'utf8'), 'a\n');
      assert.ok(fs.existsSync(path.join(f.path, '.claude', 'settings.json')));
      const sub = path.join(f.path, 'sub');
      assert.ok(!fs.existsSync(sub) || fs.readdirSync(sub).length === 0);
      const gitDir = await rig.clones.ensureClone(PROJECT);
      assert.equal(fs.existsSync(path.join(gitDir, 'modules')), false);
      assert.equal(fs.existsSync(path.join(gitDir, 'worktrees', H, 'modules')), false);
    } finally {
      process.env['HOME'] = savedHome;
    }
  });
});

describe('scratch folder symlinks', () => {
  it('refuses a symlink at the scratch folder path', async () => {
    const rig = await makeRig();
    await rig.folders.init();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-outside-'));
    fs.symlinkSync(outside, path.join(rig.root, 'work', 'scratch', H));
    await assert.rejects(rig.folders.prepareScratch(H), UnsafeWorkPathError);
  });
});
