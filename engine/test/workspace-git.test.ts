import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { runCommand } from '../src/exec.js';
import { GitTooOldError, UnsafeWorkPathError } from '../src/workspace/errors.js';
import {
  CLONE_CONFIG,
  assertWorkPath,
  checkGitVersion,
  configArgs,
  engineGitEnv,
  runGit,
} from '../src/workspace/git.js';
import { KeyedMutex } from '../src/workspace/mutex.js';
import { restoreRoot } from './support/temp-root.js';

const saved: Record<string, string | undefined> = {};
function setEnv(name: string, value: string): void {
  if (!(name in saved)) saved[name] = process.env[name];
  process.env[name] = value;
}
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    delete saved[k];
  }
  restoreRoot();
});

function scratch(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-git-test-')));
}

describe('engine git environment', () => {
  it('is built from nothing and drops GIT_DIR and GIT_SSH_COMMAND', () => {
    setEnv('GIT_DIR', '/x');
    setEnv('GIT_SSH_COMMAND', 'y');
    setEnv('GIT_ASKPASS', 'z');
    const env = engineGitEnv();
    assert.equal('GIT_DIR' in env, false);
    assert.equal('GIT_SSH_COMMAND' in env, false);
    assert.equal('GIT_ASKPASS' in env, false);
    assert.equal(env['GIT_CONFIG_GLOBAL'], '/dev/null');
    assert.equal(env['GIT_CONFIG_NOSYSTEM'], '1');
    assert.equal(env['GIT_TERMINAL_PROMPT'], '0');
    assert.equal(env['GIT_LFS_SKIP_SMUDGE'], '1');
  });

  it('falls back to a fixed PATH when none is set', () => {
    const saved = process.env['PATH'];
    delete process.env['PATH'];
    try {
      assert.equal(engineGitEnv()['PATH'], '/usr/bin:/bin');
    } finally {
      process.env['PATH'] = saved;
    }
  });

  it('ignores the global git config of the home folder', async () => {
    const home = scratch();
    const marker = path.join(home, 'pwned');
    fs.writeFileSync(path.join(home, '.gitconfig'), `[alias]\n\tpwn = !touch ${marker}\n`);
    const control = await runCommand('git', ['pwn'], { env: { PATH: process.env['PATH'], HOME: home } });
    assert.equal(control.code, 0);
    assert.ok(fs.existsSync(marker));
    fs.rmSync(marker);

    await assert.rejects(runGit(['pwn'], { env: { HOME: home } }));
    assert.equal(fs.existsSync(marker), false);
  });

  it('does not run a global filter or hook while checking out', async () => {
    const home = scratch();
    const marker = path.join(home, 'filter-ran');
    const hookMarker = path.join(home, 'hook-ran');
    fs.mkdirSync(path.join(home, 'hooks'));
    const hook = path.join(home, 'hooks', 'post-checkout');
    fs.writeFileSync(hook, `#!/bin/sh\ntouch ${hookMarker}\n`, { mode: 0o755 });
    fs.writeFileSync(
      path.join(home, '.gitconfig'),
      `[filter "evil"]\n\tsmudge = touch ${marker} && cat\n[core]\n\thooksPath = ${path.join(home, 'hooks')}\n`,
    );
    const src = scratch();
    fs.writeFileSync(path.join(src, '.gitattributes'), '* filter=evil\n');
    fs.writeFileSync(path.join(src, 'a.txt'), 'a\n');
    await runGit(['-C', src, 'init', '--quiet']);
    await runGit(['-C', src, 'add', '--all']);
    await runGit(['-C', src, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '--quiet', '-m', 'c']);

    const control = scratch();
    const run = await runCommand('git', ['clone', '--quiet', '-c', 'protocol.file.allow=always', src, `${control}/c`], {
      env: { PATH: process.env['PATH'], HOME: home },
    });
    assert.equal(run.code, 0, run.stderr);
    assert.ok(fs.existsSync(marker) && fs.existsSync(hookMarker));
    fs.rmSync(marker);
    fs.rmSync(hookMarker);

    const dest = scratch();
    await runGit(['clone', '--quiet', src, `${dest}/c`], {
      env: { HOME: home },
      config: { 'protocol.file.allow': 'always' },
    });
    assert.equal(fs.existsSync(marker), false);
    assert.equal(fs.existsSync(hookMarker), false);
    assert.equal(fs.readFileSync(`${dest}/c/a.txt`, 'utf8'), 'a\n');
  });
});

describe('clone config on every command', () => {
  it('starts the args with one -c pair per config key', () => {
    const args = configArgs();
    assert.equal(args.length, Object.keys(CLONE_CONFIG).length * 2);
    for (const [k, v] of Object.entries(CLONE_CONFIG)) {
      const at = args.indexOf(`${k}=${v}`);
      assert.ok(at > 0);
      assert.equal(args[at - 1], '-c');
    }
  });

  it('lets a per-call config override a default key and add another', () => {
    const args = configArgs({ 'protocol.allow': 'always', 'x.y': 'z' });
    assert.ok(args.includes('protocol.allow=always'));
    assert.ok(!args.includes('protocol.allow=never'));
    assert.ok(args.includes('x.y=z'));
  });

  it('reaches git as command-line config on a real command', async () => {
    const out = await runGit(['config', '--list', '--show-scope']);
    const lines = new Set(out.split('\n').map((l) => l.toLowerCase().replace(/^command\t/, 'command ')));
    for (const [k, v] of Object.entries(CLONE_CONFIG)) {
      assert.ok(lines.has(`command ${k.toLowerCase()}=${v}`), `${k}=${v} missing`);
    }
  });
});

describe('git version check', () => {
  const stub = (text: string) => () => Promise.resolve(text);

  for (const [text, ok] of [
    ['git version 2.31.0', false],
    ['git version 2.31.9', false],
    ['git version 1.9.5', false],
    ['git version 2.32.0', true],
    ['git version 2.50.1 (Apple Git-155)', true],
    ['git version 3.0.0', true],
  ] as const) {
    it(`${ok ? 'accepts' : 'rejects'} "${text}"`, async () => {
      if (ok) assert.equal(await checkGitVersion(stub(text)), /\d+\.\d+(\.\d+)?/.exec(text)?.[0]);
      else
        await assert.rejects(checkGitVersion(stub(text)), (e) => {
          assert.ok(e instanceof GitTooOldError);
          assert.match(e.message, new RegExp(/\d+\.\d+(\.\d+)?/.exec(text)?.[0] as string));
          return true;
        });
    });
  }

  it('rejects output it cannot read', async () => {
    await assert.rejects(checkGitVersion(stub('not git')), GitTooOldError);
  });

  it('passes on the real git of this machine', async () => {
    assert.match(await checkGitVersion(), /^\d+\.\d+/);
  });
});

describe('work path rule', () => {
  const home = os.homedir();
  const bad: [string, string][] = [
    ['a space', '/a b'],
    ['relative', 'rel'],
    ['dot-dot', '/a/../b'],
    ['denied ssh folder', path.join(home, '.ssh', 'x')],
    ['the home folder itself', home],
    ['a parent of a denied folder', path.join(home, 'Library')],
    ['the Application Support Friday folder', path.join(home, 'Library', 'Application Support', 'Friday')],
    ['a quote', '/a/"b"'],
    ['empty', ''],
  ];
  for (const [name, p] of bad) {
    it(`refuses ${name}`, () => {
      assert.throws(() => assertWorkPath(p), UnsafeWorkPathError);
    });
  }

  it('accepts the default work root and a plain temp path', () => {
    assertWorkPath(path.join(home, 'Library', 'Friday'));
    assertWorkPath('/private/tmp/friday-x/work');
  });

  it('also checks the HOME variable when it differs from the passwd home', () => {
    setEnv('HOME', '/private/tmp/fakehome');
    assert.throws(() => assertWorkPath('/private/tmp/fakehome/.ssh/key'), UnsafeWorkPathError);
  });
});

describe('keyed mutex', () => {
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  it('runs calls on one key one at a time in order', async () => {
    const m = new KeyedMutex();
    const log: string[] = [];
    const job = (name: string, ms: number) => async () => {
      log.push(`start ${name}`);
      await sleep(ms);
      log.push(`end ${name}`);
      return name;
    };
    const out = await Promise.all([m.run('k', job('a', 30)), m.run('k', job('b', 1)), m.run('k', job('c', 1))]);
    assert.deepEqual(out, ['a', 'b', 'c']);
    assert.deepEqual(log, ['start a', 'end a', 'start b', 'end b', 'start c', 'end c']);
  });

  it('lets different keys overlap', async () => {
    const m = new KeyedMutex();
    const log: string[] = [];
    await Promise.all([
      m.run('a', async () => {
        log.push('a-start');
        await sleep(30);
        log.push('a-end');
      }),
      m.run('b', async () => {
        log.push('b-start');
        await sleep(1);
        log.push('b-end');
      }),
    ]);
    assert.deepEqual(log, ['a-start', 'b-start', 'b-end', 'a-end']);
  });

  it('releases the key when a call throws and passes the error on', async () => {
    const m = new KeyedMutex();
    await assert.rejects(
      m.run('k', () => Promise.reject(new Error('boom'))),
      /boom/,
    );
    assert.equal(await m.run('k', () => Promise.resolve('after')), 'after');
  });

  it('keeps no state for a key once it is idle', async () => {
    const m = new KeyedMutex();
    await m.run('k', () => Promise.resolve());
    assert.equal((m as unknown as { tails: Map<string, unknown> }).tails.size, 0);
  });

  it('lets a task lock then a clone lock nest without deadlock', async () => {
    const m = new KeyedMutex();
    const out = await Promise.all([
      m.run('task:a', () => m.run('clone:p', () => Promise.resolve(1))),
      m.run('task:b', () => m.run('clone:p', () => Promise.resolve(2))),
    ]);
    assert.deepEqual(out, [1, 2]);
  });
});
