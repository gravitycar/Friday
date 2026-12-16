import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  main,
  resumeSessions,
  type ProcInfo,
  type RunnerSys,
  type RunnerSpawnOptions,
} from '../src/bartleby/runner.js';
import { RUNNER_EXIT } from '../src/bartleby/protocol.js';
import { ION_ENV_FILES } from '../src/bartleby/layout.js';
import { startProcess } from '../src/exec.js';
import { fakeClaude, fixtureLines } from './support/fake-claude.js';
import { makeRemote } from './support/git-fixtures.js';

const KEY = 'tk_abc-20261215120000-abcd';
const HANDLE = 'tk_abc';
const MIKE = process.getuid?.() ?? 1000;
const QUICKWIN = MIKE + 1;
const ARGV = ['-p', '--permission-mode', 'dontAsk', '--setting-sources', '', '--strict-mcp-config'];

interface Rig {
  base: string;
  sys: RunnerSys;
  procs: ProcInfo[];
  environs: Map<number, string[] | null>;
  signals: [number, string][];
  spawned: string[];
  survivors: Set<number>;
  stdout: string;
  stderr: string;
  chunks: Buffer[];
  runDir: string;
  work: string;
  home: string;
  writeRun(over?: Record<string, unknown>, mode?: number): void;
  go(role: string, ...args: string[]): Promise<number>;
  asWorker(): void;
  asOwner(): void;
}

function rig(): Rig {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-runner-')));
  const layout = {
    root: path.join(base, 'srv'),
    bin: path.join(base, 'srv', 'bin'),
    toolchains: path.join(base, 'srv', 'toolchains'),
    etc: path.join(base, 'srv', 'etc'),
    env: path.join(base, 'srv', 'env'),
    runs: path.join(base, 'srv', 'runs'),
    work: path.join(base, 'srv', 'work'),
    ownerHome: path.join(base, 'home-mike'),
    workerHome: path.join(base, 'home-quickwin'),
  };
  for (const d of Object.values(layout)) fs.mkdirSync(d, { recursive: true });
  const gitConfig = path.join(layout.etc, 'gitconfig');
  fs.writeFileSync(gitConfig, '');
  const nodePath = path.join(base, 'node');
  fs.writeFileSync(nodePath, '#!/bin/sh\n', { mode: 0o755 });
  const tokenFile = path.join(layout.workerHome, '.claude-oauth-token');
  const ionEnvDir = path.join(layout.env, 'ion');
  const r = {
    base,
    procs: [] as ProcInfo[],
    environs: new Map<number, string[] | null>(),
    signals: [] as [number, string][],
    spawned: [] as string[],
    survivors: new Set<number>(),
    stdout: '',
    stderr: '',
    chunks: [] as Buffer[],
    runDir: path.join(layout.runs, KEY),
    work: layout.work,
    home: layout.workerHome,
  } as unknown as Rig;
  const sys: RunnerSys = {
    layout,
    claudeBin: path.join(base, 'bin', 'claude'),
    nodePath,
    tokenFile,
    ionEnvDir,
    gitConfig,
    agentPath: process.env['PATH'] ?? '/usr/bin:/bin',
    allowFileUrl: true,
    uid: QUICKWIN,
    pid: 10,
    ids: (name) =>
      name === 'mike' ? { uid: MIKE, gid: process.getgid?.() ?? 0 } : { uid: QUICKWIN, gid: process.getgid?.() ?? 0 },
    procs: () => r.procs,
    environ: (pid) => r.environs.get(pid) ?? [],
    kill: (pid, sig) => {
      r.signals.push([pid, sig]);
      if (sig === 'SIGKILL' && !r.survivors.has(pid)) r.procs = r.procs.filter((p) => p.pid !== pid);
    },
    sleep: () => Promise.resolve(),
    spawn: async (cmd: string, args: string[], o: RunnerSpawnOptions) => {
      r.spawned.push(cmd);
      const res = await startProcess(cmd, args, {
        cwd: o.cwd,
        env: o.env,
        input: o.stdinFile === undefined ? undefined : fs.readFileSync(o.stdinFile, 'utf8'),
        timeoutMs: o.timeoutMs,
      }).result;
      return { code: res.code, stdout: res.stdout, stderr: res.stderr };
    },
    stdout: {
      write(chunk, cb) {
        r.chunks.push(Buffer.from(chunk));
        r.stdout += Buffer.from(chunk).toString('utf8');
        cb?.(null);
        return true;
      },
    },
    stderr: {
      write(chunk) {
        r.stderr += String(chunk);
        return true;
      },
    },
  };
  r.sys = sys;
  r.writeRun = (over = {}, mode = 0o644) => {
    fs.mkdirSync(r.runDir, { recursive: true });
    fs.chmodSync(r.runDir, 0o755);
    const cfg = {
      protocol: 1,
      runKey: KEY,
      handle: HANDLE,
      workDir: path.join(layout.work, HANDLE),
      tmpDir: `${path.join(layout.work, HANDLE)}.tmp`,
      clone: null,
      ionEnv: false,
      argv: ARGV,
      env: { PATH: process.env['PATH'] ?? '', HOME: layout.workerHome },
      ...over,
    };
    const file = path.join(r.runDir, 'run.json');
    fs.rmSync(file, { force: true });
    fs.writeFileSync(file, JSON.stringify(cfg));
    fs.chmodSync(file, mode);
    const prompt = path.join(r.runDir, 'prompt.md');
    if (!fs.existsSync(prompt)) fs.writeFileSync(prompt, 'the prompt text', { mode: 0o644 });
  };
  r.go = async (role, ...args) => {
    r.stdout = '';
    r.stderr = '';
    r.chunks = [];
    return main([role, ...args], sys);
  };
  r.asWorker = () => {
    sys.uid = QUICKWIN;
  };
  r.asOwner = () => {
    sys.uid = MIKE;
  };
  return r;
}

const proc = (pid: number, ppid: number, uid: number): ProcInfo => ({ pid, ppid, uid });

afterEach(() => {
  delete process.env['FAKE_ENGINE_SECRET'];
});

describe('runner role and argument checks', () => {
  it('refuses a worker command from the wrong user', async () => {
    const r = rig();
    r.asOwner();
    assert.equal(await r.go('worker', 'sessions'), RUNNER_EXIT.usage);
    r.asWorker();
    assert.equal(await r.go('owner', 'ping'), RUNNER_EXIT.usage);
  });

  const usage: string[][] = [
    ['worker', 'prepare', '../x'],
    ['worker', 'prepare'],
    ['worker', 'prepare', KEY, 'extra'],
    ['worker', 'sessions', 'extra'],
    ['worker', 'read', 'tk_abc'],
    ['worker', 'read', '../x', 'outbox'],
    ['worker', 'read', 'tk_abc', 'secrets'],
    ['worker', 'remove-clone', '../x'],
    ['worker', 'nonsense'],
    ['worker'],
    ['nobody', 'ping'],
    [],
  ];
  for (const argv of usage) {
    it(`exits 64 for ${JSON.stringify(argv)}`, async () => {
      const r = rig();
      assert.equal(await r.go(...(argv as [string])), RUNNER_EXIT.usage);
    });
  }

  const ownerUsage: string[][] = [
    ['seal', '../x'],
    ['seal'],
    ['remove', 'x y'],
    ['ping', 'extra'],
    ['sweep', 'x'],
    ['nope'],
  ];
  for (const argv of ownerUsage) {
    it(`exits 64 for owner ${JSON.stringify(argv)}`, async () => {
      const r = rig();
      r.asOwner();
      assert.equal(await r.go('owner', ...argv), RUNNER_EXIT.usage);
    });
  }
});

describe('runner owner commands', () => {
  it('pings with the protocol and whether node is ready', async () => {
    const r = rig();
    r.asOwner();
    assert.equal(await r.go('owner', 'ping'), 0);
    assert.deepEqual(JSON.parse(r.stdout), { protocol: 1, node: true });
    fs.rmSync(r.sys.nodePath);
    await r.go('owner', 'ping');
    assert.deepEqual(JSON.parse(r.stdout), { protocol: 1, node: false });
  });

  it('seals a run folder and prints the hashes', async () => {
    const r = rig();
    r.asOwner();
    fs.mkdirSync(path.join(r.runDir, 'job', 'skills'), { recursive: true });
    fs.mkdirSync(path.join(r.runDir, 'settings'), { recursive: true });
    fs.writeFileSync(path.join(r.runDir, 'job', 'skills', 'a.md'), 'alpha');
    fs.writeFileSync(path.join(r.runDir, 'prompt.md'), 'prompt', { mode: 0o666 });
    assert.equal(await r.go('owner', 'seal', KEY), 0);
    const sha = (t: string): string => createHash('sha256').update(t).digest('hex');
    assert.deepEqual(JSON.parse(r.stdout), {
      files: { 'job/skills/a.md': sha('alpha'), 'prompt.md': sha('prompt') },
      node: true,
    });
    assert.equal(fs.statSync(path.join(r.runDir, 'prompt.md')).mode & 0o777, 0o640);
    assert.equal(fs.statSync(path.join(r.runDir, 'job')).mode & 0o777, 0o750);
    assert.equal(fs.statSync(r.runDir).mode & 0o777, 0o750);
  });

  it('refuses to seal a folder with a symlink', async () => {
    const r = rig();
    r.asOwner();
    fs.mkdirSync(path.join(r.runDir, 'job'), { recursive: true });
    fs.symlinkSync('/etc/passwd', path.join(r.runDir, 'job', 'link'));
    assert.equal(await r.go('owner', 'seal', KEY), RUNNER_EXIT.badConfig);
    assert.match(r.stderr, /symlink/);
  });

  it('refuses to seal a run folder that is itself a symlink', async () => {
    const r = rig();
    r.asOwner();
    const target = path.join(r.base, 'elsewhere');
    fs.mkdirSync(target);
    fs.symlinkSync(target, r.runDir);
    assert.equal(await r.go('owner', 'seal', KEY), RUNNER_EXIT.badConfig);
  });

  it('removes one run folder and sweeps only run-key folders', async () => {
    const r = rig();
    r.asOwner();
    const other = path.join(r.sys.layout.runs, 'tk_def-20261215120000-0001');
    const stray = path.join(r.sys.layout.runs, 'keep-me');
    for (const d of [r.runDir, other, stray]) fs.mkdirSync(d, { recursive: true });
    assert.equal(await r.go('owner', 'remove', KEY), 0);
    assert.ok(!fs.existsSync(r.runDir));
    assert.ok(fs.existsSync(other));
    assert.equal(await r.go('owner', 'sweep'), 0);
    assert.ok(!fs.existsSync(other));
    assert.ok(fs.existsSync(stray));
  });
});

describe('runner process sweep', () => {
  it('never signals or counts a worker-uid process in another PID namespace and warns about it', async () => {
    const r = rig();
    r.procs = [
      { pid: 20, ppid: 1, uid: QUICKWIN },
      { pid: 40, ppid: 1, uid: QUICKWIN, container: true, command: 'postgres' },
      { pid: 41, ppid: 40, uid: QUICKWIN, container: true, command: 'redis-server' },
    ];
    r.writeRun();
    assert.equal(await r.go('worker', 'prepare', KEY), 0);
    assert.deepEqual(r.signals, [
      [20, 'SIGSTOP'],
      [20, 'SIGKILL'],
    ]);
    assert.match(r.stderr, /container-process: pid 40 \(postgres\)/);
    assert.match(r.stderr, /container-process: pid 41 \(redis-server\)/);
  });

  it('does not report a container process as an open Resume session', () => {
    const r = rig();
    r.procs = [{ pid: 40, ppid: 1, uid: QUICKWIN, container: true, command: 'postgres' }];
    r.environs.set(40, ['FRIDAY_RESUME=abc123']);
    assert.deepEqual(resumeSessions(r.sys), []);
  });

  it('stops then kills only the other quickwin processes', async () => {
    const r = rig();
    r.procs = [
      proc(5, 1, QUICKWIN),
      proc(10, 5, QUICKWIN),
      proc(11, 10, QUICKWIN),
      proc(20, 1, QUICKWIN),
      proc(21, 20, QUICKWIN),
      proc(30, 1, 0),
    ];
    r.writeRun();
    assert.equal(await r.go('worker', 'prepare', KEY), 0);
    assert.deepEqual(r.signals, [
      [20, 'SIGSTOP'],
      [21, 'SIGSTOP'],
      [20, 'SIGKILL'],
      [21, 'SIGKILL'],
    ]);
  });

  it('exits 75 when a process never leaves', async () => {
    const r = rig();
    r.procs = [proc(20, 1, QUICKWIN)];
    r.survivors.add(20);
    r.writeRun();
    assert.equal(await r.go('worker', 'prepare', KEY), RUNNER_EXIT.sweepFailed);
    assert.match(r.stderr, /1 quickwin processes did not end/);
    assert.equal(r.signals.filter(([, s]) => s === 'SIGKILL').length, 10);
  });

  it('ignores a process that vanished between the list and the signal', async () => {
    const r = rig();
    r.procs = [proc(20, 1, QUICKWIN)];
    r.sys.kill = (pid, sig) => {
      r.signals.push([pid, sig]);
      r.procs = [];
      throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    };
    r.writeRun();
    assert.equal(await r.go('worker', 'prepare', KEY), 0);
  });

  it('exits 75 for a kill that fails for another reason', async () => {
    const r = rig();
    r.procs = [proc(20, 1, QUICKWIN)];
    r.sys.kill = () => {
      throw Object.assign(new Error('nope'), { code: 'EPERM' });
    };
    r.writeRun();
    assert.notEqual(await r.go('worker', 'prepare', KEY), 0);
  });
});

describe('runner Resume sessions', () => {
  it('lists the handles of quickwin processes that carry the marker', async () => {
    const r = rig();
    r.procs = [proc(20, 1, QUICKWIN), proc(21, 1, QUICKWIN), proc(22, 1, QUICKWIN), proc(30, 1, 0)];
    r.environs.set(20, ['PATH=/bin', 'FRIDAY_RESUME=tk_a']);
    r.environs.set(21, ['FRIDAY_RESUME=../x']);
    r.environs.set(22, ['XFRIDAY_RESUME=tk_c']);
    r.environs.set(30, ['FRIDAY_RESUME=tk_root']);
    assert.equal(await r.go('worker', 'sessions'), 0);
    assert.deepEqual(JSON.parse(r.stdout), { resume: ['tk_a'] });
    assert.deepEqual(resumeSessions(r.sys), [{ pid: 20, handle: 'tk_a' }]);
  });

  it('counts a process whose environment cannot be read as no session', async () => {
    const r = rig();
    r.procs = [proc(21, 1, QUICKWIN)];
    r.environs.set(21, null);
    await r.go('worker', 'sessions');
    assert.deepEqual(JSON.parse(r.stdout), { resume: [] });
    r.writeRun();
    assert.equal(await r.go('worker', 'prepare', KEY), 0);
    assert.deepEqual(r.signals, [
      [21, 'SIGSTOP'],
      [21, 'SIGKILL'],
    ]);
  });

  it('refuses to prepare or finish over a session and sends no signal', async () => {
    const r = rig();
    r.procs = [proc(20, 1, QUICKWIN), proc(21, 1, QUICKWIN)];
    r.environs.set(20, ['FRIDAY_RESUME=tk_a']);
    r.writeRun();
    assert.equal(await r.go('worker', 'prepare', KEY), RUNNER_EXIT.resumeOpen);
    assert.equal(await r.go('worker', 'finish', KEY), RUNNER_EXIT.resumeOpen);
    assert.deepEqual(r.signals, []);
    assert.ok(!fs.existsSync(path.join(r.work, HANDLE)));
  });

  it('spares a session and its children on stop and ends the rest', async () => {
    const r = rig();
    r.procs = [proc(20, 1, QUICKWIN), proc(22, 20, QUICKWIN), proc(23, 22, QUICKWIN), proc(21, 1, QUICKWIN)];
    r.environs.set(20, ['FRIDAY_RESUME=tk_a']);
    assert.equal(await r.go('worker', 'stop'), 0);
    assert.deepEqual(r.signals, [
      [21, 'SIGSTOP'],
      [21, 'SIGKILL'],
    ]);
    assert.deepEqual(JSON.parse(r.stdout), { ended: 1 });
  });
});

describe('runner prepare', () => {
  it('removes quickwin user settings and keeps unrelated files', async () => {
    const r = rig();
    const claude = path.join(r.home, '.claude');
    for (const d of ['skills/s', 'agents', 'commands', 'hooks', 'plugins/p', 'projects'])
      fs.mkdirSync(path.join(claude, d), { recursive: true });
    for (const f of ['settings.json', 'settings.local.json', 'CLAUDE.md', 'projects/keep.txt'])
      fs.writeFileSync(path.join(claude, f), 'x');
    r.writeRun();
    assert.equal(await r.go('worker', 'prepare', KEY), 0);
    for (const gone of [
      'settings.json',
      'settings.local.json',
      'CLAUDE.md',
      'skills',
      'agents',
      'commands',
      'hooks',
      'plugins',
    ]) {
      assert.ok(!fs.existsSync(path.join(claude, gone)), gone);
    }
    assert.ok(fs.existsSync(path.join(claude, 'projects', 'keep.txt')));
  });

  it('starts every run from a fresh clone at the branch and prints the head', async () => {
    const remote = await makeRemote();
    await remote.commit({ 'a.txt': 'one' });
    const head = await remote.commit({ 'b.txt': 'two' }, { branch: 'feature' });
    const r = rig();
    fs.mkdirSync(path.join(r.work, HANDLE), { recursive: true });
    fs.writeFileSync(path.join(r.work, HANDLE, 'stale.txt'), 'left behind');
    fs.mkdirSync(`${path.join(r.work, HANDLE)}.tmp`);
    fs.writeFileSync(path.join(`${path.join(r.work, HANDLE)}.tmp`, 'stale-tmp'), 'x');
    r.writeRun({ clone: { url: remote.dir, branch: 'feature' } });
    assert.equal(await r.go('worker', 'prepare', KEY), 0, r.stderr);
    const dir = path.join(r.work, HANDLE);
    assert.ok(!fs.existsSync(path.join(dir, 'stale.txt')));
    assert.ok(fs.existsSync(path.join(dir, 'b.txt')));
    assert.deepEqual(JSON.parse(r.stdout), { head });
    assert.deepEqual(fs.readdirSync(`${dir}.tmp`), []);
    assert.ok(fs.existsSync(path.join(dir, '.friday')));
    assert.ok(fs.readFileSync(path.join(dir, '.git', 'info', 'exclude'), 'utf8').includes('/.friday/'));
    assert.deepEqual(r.spawned.slice(0, 1), ['git']);
  });

  it('clones again over the previous clone on the next run', async () => {
    const remote = await makeRemote();
    await remote.commit({ 'a.txt': 'one' }, { branch: 'feature' });
    const r = rig();
    r.writeRun({ clone: { url: remote.dir, branch: 'feature' } });
    await r.go('worker', 'prepare', KEY);
    fs.writeFileSync(path.join(r.work, HANDLE, 'dirty.txt'), 'dirty');
    const next = await remote.commit({ 'c.txt': 'three' }, { branch: 'feature' });
    assert.equal(await r.go('worker', 'prepare', KEY), 0);
    assert.ok(!fs.existsSync(path.join(r.work, HANDLE, 'dirty.txt')));
    assert.deepEqual(JSON.parse(r.stdout), { head: next });
  });

  it('exits 74 when the branch is missing and 73 when the clone fails otherwise', async () => {
    const remote = await makeRemote();
    await remote.commit({ 'a.txt': 'one' }, { branch: 'feature' });
    const r = rig();
    r.writeRun({ clone: { url: remote.dir, branch: 'nope' } });
    assert.equal(await r.go('worker', 'prepare', KEY), RUNNER_EXIT.branchMissing);
    r.writeRun({ clone: { url: path.join(r.base, 'no-such-repo'), branch: 'feature' } });
    assert.equal(await r.go('worker', 'prepare', KEY), RUNNER_EXIT.cloneFailed);
  });

  it('makes an empty folder when there is nothing to clone', async () => {
    const r = rig();
    r.writeRun();
    assert.equal(await r.go('worker', 'prepare', KEY), 0);
    assert.deepEqual(JSON.parse(r.stdout), { head: null });
    assert.ok(fs.existsSync(path.join(r.work, HANDLE, '.friday')));
    assert.ok(fs.existsSync(`${path.join(r.work, HANDLE)}.tmp`));
  });

  it('copies the Ion environment files with mode 0600', async () => {
    const r = rig();
    for (const rel of ION_ENV_FILES) {
      const from = path.join(r.sys.ionEnvDir, rel);
      fs.mkdirSync(path.dirname(from), { recursive: true });
      fs.writeFileSync(from, `value-of-${rel}`, { mode: 0o644 });
    }
    r.writeRun({ ionEnv: true });
    assert.equal(await r.go('worker', 'prepare', KEY), 0);
    for (const rel of ION_ENV_FILES) {
      const to = path.join(r.work, HANDLE, rel);
      assert.equal(fs.readFileSync(to, 'utf8'), `value-of-${rel}`);
      assert.equal(fs.statSync(to).mode & 0o777, 0o600);
    }
  });

  it('fails when an Ion environment file is missing', async () => {
    const r = rig();
    r.writeRun({ ionEnv: true });
    assert.equal(await r.go('worker', 'prepare', KEY), RUNNER_EXIT.badConfig);
  });
});

describe('runner config checks', () => {
  it('refuses a run.json that the worker could change', async () => {
    const r = rig();
    r.writeRun({}, 0o666);
    assert.equal(await r.go('worker', 'prepare', KEY), RUNNER_EXIT.badConfig);
    assert.match(r.stderr, /writable/);
    assert.equal(await r.go('worker', 'run', KEY), RUNNER_EXIT.badConfig);
  });

  it('refuses a run.json that is a symlink', async () => {
    const r = rig();
    r.writeRun();
    const real = path.join(r.base, 'real.json');
    fs.renameSync(path.join(r.runDir, 'run.json'), real);
    fs.symlinkSync(real, path.join(r.runDir, 'run.json'));
    assert.equal(await r.go('worker', 'prepare', KEY), RUNNER_EXIT.badConfig);
    assert.match(r.stderr, /symlink/);
  });

  it('refuses a run folder that the worker could change', async () => {
    const r = rig();
    r.writeRun();
    fs.chmodSync(r.runDir, 0o777);
    assert.equal(await r.go('worker', 'prepare', KEY), RUNNER_EXIT.badConfig);
  });

  it('refuses a run folder owned by someone else', async () => {
    const r = rig();
    r.writeRun();
    r.sys.ids = (name) => ({ uid: name === 'mike' ? MIKE + 5 : QUICKWIN, gid: 0 });
    assert.equal(await r.go('worker', 'prepare', KEY), RUNNER_EXIT.badConfig);
  });

  const tampered: [string, Record<string, unknown>][] = [
    ['another run key', { runKey: 'tk_zzz-20261215120000-abcd' }],
    ['another handle', { handle: 'tk_zzz' }],
    ['a work folder elsewhere', { workDir: '/etc' }],
    ['a temp folder elsewhere', { tmpDir: '/etc' }],
    ['the wrong protocol', { protocol: 2 }],
    ['an http clone address', { clone: { url: 'http://gitlab.com/a/b.git', branch: 'x' } }],
    ['a file clone address', { clone: { url: 'file:///etc', branch: 'x' } }],
    ['another host', { clone: { url: 'https://evil.example/a/b.git', branch: 'x' } }],
    ['an option-looking branch', { clone: { url: 'https://gitlab.com/a/b.git', branch: '--upload-pack=x' } }],
    ['a branch with a space', { clone: { url: 'https://gitlab.com/a/b.git', branch: 'a b' } }],
    ['a bad argv', { argv: [1] }],
    ['a bad env', { env: { A: 1 } }],
    ['a bad ionEnv', { ionEnv: 'yes' }],
  ];
  for (const [name, over] of tampered) {
    it(`refuses a run.json with ${name}`, async () => {
      const r = rig();
      r.sys.allowFileUrl = false;
      r.writeRun(over);
      assert.equal(await r.go('worker', 'prepare', KEY), RUNNER_EXIT.badConfig);
      assert.deepEqual(r.spawned, []);
    });
  }

  it('refuses a run.json that does not parse', async () => {
    const r = rig();
    r.writeRun();
    fs.chmodSync(path.join(r.runDir, 'run.json'), 0o644);
    fs.writeFileSync(path.join(r.runDir, 'run.json'), '{nope');
    assert.equal(await r.go('worker', 'prepare', KEY), RUNNER_EXIT.badConfig);
  });
});

describe('runner run', () => {
  function claude(r: Rig): string {
    return fakeClaude(path.join(r.base, 'bin'), {
      lines: fixtureLines('success'),
      dump: path.join(r.base, 'dump'),
      exitCode: 3,
    });
  }

  it('runs claude with the prompt on stdin, the login token and no engine secrets', async () => {
    const r = rig();
    claude(r);
    process.env['FAKE_ENGINE_SECRET'] = 'engine-secret-value';
    fs.writeFileSync(r.sys.tokenFile, 'oauth-token-value\n');
    r.writeRun();
    fs.mkdirSync(path.join(r.work, HANDLE), { recursive: true });
    assert.equal(await r.go('worker', 'run', KEY), 3);
    const dump = path.join(r.base, 'dump');
    assert.equal(fs.readFileSync(path.join(dump, 'stdin'), 'utf8'), 'the prompt text');
    const env = fs.readFileSync(path.join(dump, 'env'), 'utf8');
    assert.ok(env.includes('CLAUDE_CODE_OAUTH_TOKEN=oauth-token-value\n'));
    assert.ok(!env.includes('FAKE_ENGINE_SECRET'));
    assert.deepEqual(fs.readFileSync(path.join(dump, 'argv'), 'utf8').split('\n').slice(0, -1), ARGV);
    assert.equal(fs.readFileSync(path.join(dump, 'cwd'), 'utf8').trim(), fs.realpathSync(path.join(r.work, HANDLE)));
  });

  it('exits 77 when the token file is missing or empty and starts nothing', async () => {
    const r = rig();
    claude(r);
    r.writeRun();
    fs.mkdirSync(path.join(r.work, HANDLE), { recursive: true });
    assert.equal(await r.go('worker', 'run', KEY), RUNNER_EXIT.tokenMissing);
    fs.writeFileSync(r.sys.tokenFile, '  \n');
    assert.equal(await r.go('worker', 'run', KEY), RUNNER_EXIT.tokenMissing);
    assert.deepEqual(r.spawned, []);
  });

  const missing: [string, string[]][] = [
    ['--strict-mcp-config', ['-p', '--permission-mode', 'dontAsk', '--setting-sources', '']],
    ['dontAsk', ['-p', '--permission-mode', 'acceptEdits', '--setting-sources', '', '--strict-mcp-config']],
    ['the permission mode', ['-p', '--setting-sources', '', '--strict-mcp-config']],
    [
      'an empty setting-sources value',
      ['-p', '--permission-mode', 'dontAsk', '--setting-sources', 'user', '--strict-mcp-config'],
    ],
    ['setting-sources', ['-p', '--permission-mode', 'dontAsk', '--strict-mcp-config']],
  ];
  for (const [name, argv] of missing) {
    it(`refuses to start claude without ${name}`, async () => {
      const r = rig();
      claude(r);
      fs.writeFileSync(r.sys.tokenFile, 'tok');
      r.writeRun({ argv });
      assert.equal(await r.go('worker', 'run', KEY), RUNNER_EXIT.badConfig);
      assert.deepEqual(r.spawned, []);
    });
  }

  it('removes the user settings again before it starts claude', async () => {
    const r = rig();
    claude(r);
    fs.writeFileSync(r.sys.tokenFile, 'tok');
    const settings = path.join(r.home, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    fs.writeFileSync(settings, '{}');
    r.writeRun();
    fs.mkdirSync(path.join(r.work, HANDLE), { recursive: true });
    await r.go('worker', 'run', KEY);
    assert.ok(!fs.existsSync(settings));
  });
});

describe('runner finish and read', () => {
  function handbackRig(): Rig {
    const r = rig();
    fs.mkdirSync(path.join(r.work, HANDLE, '.friday'), { recursive: true });
    return r;
  }

  it('reports which handback files exist without following symlinks', async () => {
    const r = handbackRig();
    const dir = path.join(r.work, HANDLE, '.friday');
    fs.writeFileSync(path.join(dir, 'outbox.json'), '{"version":1}');
    fs.symlinkSync('/etc/passwd', path.join(dir, 'handback.bundle'));
    assert.equal(await r.go('worker', 'finish', KEY), 0);
    assert.deepEqual(JSON.parse(r.stdout), {
      outbox: { kind: 'file', size: 13 },
      bundle: { kind: 'symlink', size: 11 },
    });
  });

  it('reports missing files as null and a folder as other', async () => {
    const r = handbackRig();
    fs.mkdirSync(path.join(r.work, HANDLE, '.friday', 'handback.bundle'));
    await r.go('worker', 'finish', KEY);
    const out = JSON.parse(r.stdout) as { outbox: unknown; bundle: { kind: string } };
    assert.equal(out.outbox, null);
    assert.equal(out.bundle.kind, 'other');
  });

  it('ends leftover processes when it finishes', async () => {
    const r = handbackRig();
    r.procs = [proc(21, 1, QUICKWIN)];
    assert.equal(await r.go('worker', 'finish', KEY), 0);
    assert.deepEqual(r.signals, [
      [21, 'SIGSTOP'],
      [21, 'SIGKILL'],
    ]);
  });

  it('exits 75 from finish when a process never leaves', async () => {
    const r = handbackRig();
    r.procs = [proc(21, 1, QUICKWIN)];
    r.survivors.add(21);
    assert.equal(await r.go('worker', 'finish', KEY), RUNNER_EXIT.sweepFailed);
    assert.equal(r.stdout, '');
  });

  it('streams a regular file byte for byte', async () => {
    const r = handbackRig();
    const bytes = Buffer.from([0, 255, 10, 13, 200]);
    fs.writeFileSync(path.join(r.work, HANDLE, '.friday', 'handback.bundle'), bytes);
    assert.equal(await r.go('worker', 'read', HANDLE, 'bundle'), 0);
    assert.deepEqual(Buffer.concat(r.chunks), bytes);
  });

  it('refuses a symlinked bundle and a symlinked outbox', async () => {
    const r = handbackRig();
    const dir = path.join(r.work, HANDLE, '.friday');
    fs.writeFileSync(path.join(r.base, 'secret'), 'secret');
    fs.symlinkSync(path.join(r.base, 'secret'), path.join(dir, 'handback.bundle'));
    fs.symlinkSync(path.join(r.base, 'secret'), path.join(dir, 'outbox.json'));
    assert.equal(await r.go('worker', 'read', HANDLE, 'bundle'), RUNNER_EXIT.badConfig);
    assert.equal(await r.go('worker', 'read', HANDLE, 'outbox'), RUNNER_EXIT.badConfig);
    assert.equal(r.stdout, '');
  });

  it('refuses a work folder or .friday folder that is a symlink', async () => {
    const r = rig();
    const elsewhere = path.join(r.base, 'elsewhere');
    fs.mkdirSync(path.join(elsewhere, '.friday'), { recursive: true });
    fs.writeFileSync(path.join(elsewhere, '.friday', 'outbox.json'), 'x');
    fs.symlinkSync(elsewhere, path.join(r.work, HANDLE));
    assert.equal(await r.go('worker', 'read', HANDLE, 'outbox'), RUNNER_EXIT.badConfig);
    fs.rmSync(path.join(r.work, HANDLE));
    fs.mkdirSync(path.join(r.work, HANDLE));
    fs.symlinkSync(path.join(elsewhere, '.friday'), path.join(r.work, HANDLE, '.friday'));
    assert.equal(await r.go('worker', 'read', HANDLE, 'outbox'), RUNNER_EXIT.badConfig);
  });

  it('refuses an outbox over one MiB and accepts one of exactly one MiB', async () => {
    const r = handbackRig();
    const file = path.join(r.work, HANDLE, '.friday', 'outbox.json');
    fs.writeFileSync(file, Buffer.alloc(2 << 20, 97));
    assert.equal(await r.go('worker', 'read', HANDLE, 'outbox'), RUNNER_EXIT.badConfig);
    assert.equal(r.stdout, '');
    fs.writeFileSync(file, Buffer.alloc(1 << 20, 97));
    assert.equal(await r.go('worker', 'read', HANDLE, 'outbox'), 0);
    assert.equal(Buffer.concat(r.chunks).length, 1 << 20);
  });

  it('exits 78 when the file or the folder does not exist', async () => {
    const r = handbackRig();
    assert.equal(await r.go('worker', 'read', HANDLE, 'outbox'), RUNNER_EXIT.notFound);
    assert.equal(await r.go('worker', 'read', 'tk_nothere', 'outbox'), RUNNER_EXIT.notFound);
  });

  it('refuses a folder where a file should be', async () => {
    const r = handbackRig();
    fs.mkdirSync(path.join(r.work, HANDLE, '.friday', 'outbox.json'));
    assert.notEqual(await r.go('worker', 'read', HANDLE, 'outbox'), 0);
  });
});

describe('runner clone listing', () => {
  it('lists handle-named folders only and removes a clone with its temp folder', async () => {
    const r = rig();
    for (const d of ['tk_a', 'tk_a.tmp', 'tk_b', 'other', '.hidden']) fs.mkdirSync(path.join(r.work, d));
    assert.equal(await r.go('worker', 'list-clones'), 0);
    assert.deepEqual((JSON.parse(r.stdout) as { clones: string[] }).clones.sort(), ['tk_a', 'tk_b']);
    assert.equal(await r.go('worker', 'remove-clone', 'tk_a'), 0);
    assert.ok(!fs.existsSync(path.join(r.work, 'tk_a')));
    assert.ok(!fs.existsSync(path.join(r.work, 'tk_a.tmp')));
    assert.ok(fs.existsSync(path.join(r.work, 'tk_b')));
    assert.ok(fs.existsSync(path.join(r.work, 'other')));
  });

  it('lists nothing when the work folder does not exist', async () => {
    const r = rig();
    fs.rmSync(r.work, { recursive: true });
    assert.equal(await r.go('worker', 'list-clones'), 0);
    assert.deepEqual(JSON.parse(r.stdout), { clones: [] });
  });
});
