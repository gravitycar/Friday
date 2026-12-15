import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  BARTLEBY_LAYOUT,
  OWNERSHIP_AUDIT,
  POC_BIN_FILES,
  POC_LEFTOVERS,
  WORKER_POC_LEFTOVERS,
} from '../src/bartleby/layout.js';
import { SSH_OPTS } from '../src/bartleby/remote.js';
import { runCommand, type ExecResult } from '../src/exec.js';
import { loadState, saveState } from '../scripts/retire-poc/deps.js';
import {
  bartlebyAudit,
  judgeRetirementAudit,
  retireBartleby,
  retireList,
} from '../scripts/retire-poc/retire-bartleby.js';
import { RetireRefusedError } from '../scripts/retire-poc/retire-mac.js';
import { makeRig, result, type RetireRig } from './support/retire-rig.js';
import { restoreRoot } from './support/temp-root.js';

const SCRIPT = path.resolve(import.meta.dirname, '../../../bartleby/retire-poc-remote.sh');
const SAFE_WORD = /^[A-Za-z0-9_./:=@+-]+$/;

interface Remote {
  rig: RetireRig;
  ssh: string[][];
  scp: string[][];
  uploaded: { script: string; list: string }[];
  auditStdout: string;
  auditCode: number;
  scriptCode: number;
}

function remote(): Remote {
  const rig = makeRig();
  const r: Remote = {
    rig,
    ssh: [],
    scp: [],
    uploaded: [],
    auditStdout: '{"findings":[],"counts":{"fail":0,"warn":0}}',
    auditCode: 0,
    scriptCode: 0,
  };
  const orig = rig.d.run;
  rig.d.run = (cmd, args, o) => {
    if (cmd === 'ssh') {
      r.ssh.push([...args]);
      const words = args.slice(SSH_OPTS.length + 1);
      if (words[0] === 'bash' && words[1] === OWNERSHIP_AUDIT) {
        return Promise.resolve(result(r.auditCode, r.auditStdout));
      }
      if (words[0] === 'bash') {
        return Promise.resolve({
          ...result(r.scriptCode, 'removed /srv/quickwin/maps\nabsent /srv/quickwin/mirrors\n'),
          stderr: r.scriptCode === 0 ? '' : 'nope',
        });
      }
      return Promise.resolve(result(0));
    }
    if (cmd === 'scp') {
      r.scp.push([...args]);
      r.uploaded.push({
        script: String(args[args.length - 3]),
        list: fs.readFileSync(String(args[args.length - 2]), 'utf8'),
      });
      return Promise.resolve(result(0));
    }
    return orig(cmd, args, o);
  };
  return r;
}

function idle(r: Remote): void {
  r.rig.sys.engineStatus = { ...r.rig.sys.engineStatus, state: 'paused' };
}

describe('retireList', () => {
  it('lists the root, worker and owner paths from the layout', () => {
    const list = retireList();
    assert.deepEqual(
      list.filter((e) => e.as === 'root').map((e) => e.path),
      POC_LEFTOVERS.filter((p) => !p.startsWith(`${BARTLEBY_LAYOUT.work}/`)),
    );
    assert.deepEqual(
      list.filter((e) => e.as === 'worker').map((e) => e.path),
      [...POC_LEFTOVERS.filter((p) => p.startsWith(`${BARTLEBY_LAYOUT.work}/`)), ...WORKER_POC_LEFTOVERS],
    );
    assert.deepEqual(
      list.filter((e) => e.as === 'owner').map((e) => e.path),
      POC_BIN_FILES.map((f) => `${BARTLEBY_LAYOUT.bin}/${f}`),
    );
    assert.ok(list.some((e) => e.path === '/srv/quickwin/mirrors' && e.as === 'root'));
    assert.ok(list.some((e) => e.path === '/srv/quickwin/maps' && e.as === 'root'));
    assert.ok(list.some((e) => e.path === '/srv/quickwin/work/ion' && e.as === 'worker'));
    assert.ok(list.some((e) => e.path === '/home/quickwin/.local/bin/claude' && e.as === 'worker'));
  });

  it('never lists a path the v1 runtime needs', () => {
    const keep = [BARTLEBY_LAYOUT.bin, '/srv/quickwin', '/home/quickwin', OWNERSHIP_AUDIT];
    for (const e of retireList()) {
      assert.ok(!keep.includes(e.path), e.path);
      assert.ok(
        !e.path.includes('friday-runner') && !e.path.includes('friday-stage') && !e.path.includes('ownership-audit'),
      );
      assert.ok(!e.path.startsWith(`${BARTLEBY_LAYOUT.bin}/`) || e.as === 'owner');
    }
  });
});

describe('retireBartleby', () => {
  afterEach(restoreRoot);

  it('without --yes prints the plan and makes no remote call', async () => {
    const r = remote();
    idle(r);
    await retireBartleby(r.rig.d, { yes: false });
    assert.equal(r.ssh.length, 0);
    assert.equal(r.scp.length, 0);
    assert.ok(r.rig.out.some((l) => l.includes('remove /srv/quickwin/maps (as root)')));
    assert.ok(r.rig.out.some((l) => /Nothing was changed/.test(l)));
  });

  it('refuses while the engine is running or an agent is running, before any remote call', async () => {
    for (const status of [
      { state: 'running' as const, running: { mac: 0, bartleby: 0 } },
      { state: 'paused' as const, running: { mac: 1, bartleby: 0 } },
      { state: 'paused' as const, running: { mac: 0, bartleby: 1 } },
    ]) {
      const r = remote();
      r.rig.sys.engineStatus = { ...r.rig.sys.engineStatus, ...status };
      await assert.rejects(
        retireBartleby(r.rig.d, { yes: true }),
        (e) => e instanceof RetireRefusedError && /Pause the engine/.test(e.message),
      );
      assert.equal(r.ssh.length, 0);
      restoreRoot();
    }
  });

  it('refuses when the engine does not answer', async () => {
    const r = remote();
    r.rig.sys.engineAnswers = false;
    await assert.rejects(retireBartleby(r.rig.d, { yes: true }), RetireRefusedError);
    assert.equal(r.ssh.length, 0);
  });

  it('with --yes makes the folder, uploads script and list, runs it, removes the folder, then audits', async () => {
    const r = remote();
    idle(r);
    await retireBartleby(r.rig.d, { yes: true });
    const words = r.ssh.map((a) => a.slice(SSH_OPTS.length + 1).join(' '));
    assert.deepEqual(words, [
      'mkdir -p -m 700 .friday-retire',
      'bash .friday-retire/retire-poc-remote.sh .friday-retire/retire-list.txt',
      'rm -rf .friday-retire',
      `bash ${OWNERSHIP_AUDIT} --expect-idle --json`,
    ]);
    assert.equal(r.scp.length, 1);
    assert.equal(r.scp[0]?.at(-1), 'bartleby.test:.friday-retire/');
    assert.deepEqual(r.scp[0]?.slice(0, 5), ['-q', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10']);
    assert.ok(r.uploaded[0]?.script.endsWith(path.join('bartleby', 'retire-poc-remote.sh')));
    assert.equal(
      r.uploaded[0]?.list,
      `${retireList()
        .map((e) => `${e.as} ${e.path}`)
        .join('\n')}\n`,
    );
    assert.ok(r.rig.out.includes('removed /srv/quickwin/maps'));
    assert.ok(r.rig.out.includes('Bartleby audit: clean.'));
  });

  it('puts -n first on every ssh call and sends only safe words', async () => {
    const r = remote();
    idle(r);
    await retireBartleby(r.rig.d, { yes: true });
    await bartlebyAudit(r.rig.d);
    assert.ok(r.ssh.length >= 4);
    for (const args of r.ssh) {
      assert.deepEqual(args.slice(0, SSH_OPTS.length), SSH_OPTS);
      assert.equal(args[0], '-n');
      assert.equal(args[SSH_OPTS.length], 'bartleby.test');
      for (const w of args.slice(SSH_OPTS.length + 1)) assert.match(w, SAFE_WORD);
    }
  });

  it('removes the remote folder even when the script fails, then fails with its stderr', async () => {
    const r = remote();
    idle(r);
    r.scriptCode = 2;
    await assert.rejects(retireBartleby(r.rig.d, { yes: true }), /script exited 2: nope/);
    const words = r.ssh.map((a) => a.slice(SSH_OPTS.length + 1).join(' '));
    assert.ok(words.includes('rm -rf .friday-retire'));
    assert.ok(!words.some((w) => w.includes('ownership-audit')));
    assert.equal(await loadState(), null);
  });

  it('leaves no temporary list file behind', async () => {
    const r = remote();
    idle(r);
    await retireBartleby(r.rig.d, { yes: true });
    assert.ok(!fs.existsSync(path.dirname(String(r.scp[0]?.at(-2)))));
  });

  it('fails when the audit afterwards still finds a poc-leftover, and does not mark the step', async () => {
    const r = remote();
    idle(r);
    await saveState({ version: 1, stamp: 's', pocHome: '/x', mapsRoot: '/y', clones: [], steps: { mac: 't' } });
    r.auditStdout = JSON.stringify({
      findings: [{ severity: 'warn', rule: 'poc-leftover', path: '/srv/quickwin/maps', detail: 'd' }],
      counts: { fail: 0, warn: 1 },
    });
    await assert.rejects(retireBartleby(r.rig.d, { yes: true }), /audit is not clean/);
    assert.equal((await loadState())?.steps.bartleby, undefined);
  });

  it('marks the bartleby step when the audit is clean', async () => {
    const r = remote();
    idle(r);
    await saveState({ version: 1, stamp: 's', pocHome: '/x', mapsRoot: '/y', clones: [], steps: { mac: 't' } });
    await retireBartleby(r.rig.d, { yes: true });
    assert.equal((await loadState())?.steps.bartleby, '2026-12-15T12:00:00.000Z');
  });

  it('refuses a host name that is not a plain name', async () => {
    const r = remote();
    idle(r);
    for (const host of ['-oProxyCommand=x', 'a b', 'host;rm', '']) {
      r.rig.d.sshHost = () => Promise.resolve(host);
      await assert.rejects(retireBartleby(r.rig.d, { yes: true }), /usable Bartleby host/, host);
    }
    assert.equal(r.ssh.length, 0);
  });
});

describe('the Bartleby audit verdict', () => {
  afterEach(restoreRoot);

  it('fails on a poc-leftover finding and passes with exit 0 and none', () => {
    const leftover = JSON.stringify({
      findings: [{ severity: 'warn', rule: 'poc-leftover', path: '/p', detail: 'd' }],
      counts: { fail: 0, warn: 1 },
    });
    const clean = JSON.stringify({ findings: [], counts: { fail: 0, warn: 0 } });
    assert.equal(judgeRetirementAudit(0, leftover, '').pass, false);
    assert.match(judgeRetirementAudit(0, leftover, '').why, /poc-leftover \/p/);
    assert.equal(judgeRetirementAudit(0, clean, '').pass, true);
  });

  it('passes other warnings only when exit is 0 and fails on a non-zero exit', () => {
    const other = JSON.stringify({
      findings: [{ severity: 'warn', rule: 'not-scanned', detail: 'd' }],
      counts: { fail: 0, warn: 1 },
    });
    assert.equal(judgeRetirementAudit(0, other, '').pass, true);
    assert.equal(judgeRetirementAudit(1, other, '').pass, false);
    const failure = JSON.stringify({
      findings: [{ severity: 'fail', rule: 'symlink-escape', detail: 'd' }],
      counts: { fail: 1, warn: 0 },
    });
    assert.equal(judgeRetirementAudit(1, failure, '').pass, false);
  });

  it('fails when the audit could not run or printed junk', () => {
    for (const code of [2, 255, 127]) assert.equal(judgeRetirementAudit(code, '', 'ssh: down').pass, false);
    assert.match(judgeRetirementAudit(2, '', 'ssh: down').why, /could not run \(exit 2\): ssh: down/);
    assert.match(judgeRetirementAudit(0, 'not json', '').why, /unreadable/);
  });

  it('asks the audit with --expect-idle --json and reports a timeout as a failure', async () => {
    const r = remote();
    r.rig.d.run = () => Promise.resolve({ ...result(0), timedOut: true });
    const v = await bartlebyAudit(r.rig.d);
    assert.equal(v.pass, false);
    assert.match(v.why, /timed out/);
  });

  it('parses the findings and the exit code from the remote audit', async () => {
    const r = remote();
    r.auditCode = 1;
    r.auditStdout = JSON.stringify({
      findings: [{ severity: 'fail', rule: 'symlink-escape', detail: 'd' }],
      counts: { fail: 1, warn: 0 },
    });
    const v = await bartlebyAudit(r.rig.d);
    assert.equal(v.code, 1);
    assert.equal(v.findings.length, 1);
    assert.equal(v.pass, false);
  });
});

describe('retire-poc-remote.sh against stub sudo, id, pgrep, test and rm', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  interface Rig {
    dir: string;
    tree: string;
    log: string;
    bin: string;
    env: NodeJS.ProcessEnv;
  }

  function rig(opts: { user?: string; busy?: boolean } = {}): Rig {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-retire-rig-')));
    dirs.push(dir);
    const bin = path.join(dir, 'bin');
    const tree = path.join(dir, 'tree');
    fs.mkdirSync(bin);
    fs.mkdirSync(path.join(tree, 'srv', 'quickwin', 'bin'), { recursive: true });
    fs.mkdirSync(path.join(tree, 'srv', 'quickwin', 'work'), { recursive: true });
    fs.mkdirSync(path.join(tree, 'home', 'quickwin', '.local', 'bin'), { recursive: true });
    fs.mkdirSync(path.join(tree, 'home', 'quickwin', '.local', 'share'), { recursive: true });
    const log = path.join(dir, 'log');
    fs.writeFileSync(log, '');
    const stub = (name: string, body: string): void =>
      fs.writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
    const remap = `: "\${TREE:?}"\nremap() { case "$1" in /srv/quickwin|/srv/quickwin/*|/home/quickwin|/home/quickwin/*) printf '%s' "$TREE$1";; *) printf '%s' "$1";; esac; }`;
    stub(
      'sudo',
      `echo "sudo $*" >> "$LOG"\nwhile true; do case "$1" in -n) shift;; -u) shift 2;; *) break;; esac; done\nexec "$@"`,
    );
    stub('id', `echo ${opts.user ?? 'mike'}`);
    stub('pgrep', `echo "pgrep $*" >> "$LOG"\n${opts.busy ? 'exit 0' : 'exit 1'}`);
    stub(
      'test',
      `${remap}\nfor a in "$@"; do last="$a"; done\nargs=("\${@:1:$#-1}")\nexec /bin/test "\${args[@]}" "$(remap "$last")"`,
    );
    stub(
      'rm',
      `${remap}\necho "rm $*" >> "$LOG"\nfor a in "$@"; do last="$a"; done\n[ "$1" = "-rf" ] && [ "$2" = "--one-file-system" ] && [ "$3" = "--" ] || exit 64\ntarget="$(remap "$last")"\ncase "$target" in "$TREE"/*) ;; *) echo "stub rm outside the tree: $target" >&2; exit 65;; esac\nexec /bin/rm -rf -- "$target"`,
    );
    const bashEnv = path.join(dir, 'bash_env');
    fs.writeFileSync(bashEnv, `test() { "${bin}/test" "$@"; }\n`);
    const env = { PATH: `${bin}:/usr/bin:/bin`, TREE: tree, LOG: log, BASH_ENV: bashEnv };
    return { dir, tree, log, bin, env };
  }

  function mk(r: Rig, rel: string, kind: 'file' | 'dir' | 'link' = 'dir', target = ''): string {
    const p = path.join(r.tree, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    if (kind === 'dir') {
      fs.mkdirSync(p, { recursive: true });
      fs.writeFileSync(path.join(p, 'content'), 'x');
    } else if (kind === 'file') fs.writeFileSync(p, 'x');
    else fs.symlinkSync(target, p);
    return p;
  }

  async function runScript(r: Rig, lines: string[]): Promise<{ res: ExecResult; log: string }> {
    const list = path.join(r.dir, 'list.txt');
    fs.writeFileSync(list, `${lines.join('\n')}\n`);
    const res = await runCommand('bash', [SCRIPT, list], { env: r.env, timeoutMs: 30_000 });
    return { res, log: fs.readFileSync(r.log, 'utf8') };
  }

  it('has valid bash syntax', async () => {
    const res = await runCommand('bash', ['-n', SCRIPT]);
    assert.equal(res.code, 0, res.stderr);
  });

  it('does not touch the real /srv/quickwin on this machine', () => {
    assert.equal(fs.existsSync('/srv/quickwin'), false);
  });

  it('removes each listed path as the right user and reports removed or absent', async () => {
    const r = rig();
    mk(r, 'srv/quickwin/maps');
    mk(r, 'srv/quickwin/work/ion');
    mk(r, 'srv/quickwin/bin/quickwin-claude.sh', 'file');
    mk(r, 'home/quickwin/.local/bin/claude', 'file');
    const lines = retireList().map((e) => `${e.as} ${e.path}`);
    const { res, log } = await runScript(r, lines);
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /^removed \/srv\/quickwin\/maps$/m);
    assert.match(res.stdout, /^absent \/srv\/quickwin\/mirrors$/m);
    assert.match(res.stdout, /^removed \/srv\/quickwin\/work\/ion$/m);
    assert.match(res.stdout, /^absent \/srv\/quickwin\/work\/roost$/m);
    assert.match(res.stdout, /^removed \/srv\/quickwin\/bin\/quickwin-claude\.sh$/m);
    assert.match(res.stdout, /^removed \/home\/quickwin\/\.local\/bin\/claude$/m);
    assert.match(log, /^sudo -n test -e \/srv\/quickwin\/maps$/m);
    assert.match(log, /^sudo -n rm -rf --one-file-system -- \/srv\/quickwin\/maps$/m);
    assert.match(log, /^sudo -n -u quickwin rm -rf --one-file-system -- \/srv\/quickwin\/work\/ion$/m);
    assert.match(log, /^sudo -n -u quickwin rm -rf --one-file-system -- \/home\/quickwin\/\.local\/bin\/claude$/m);
    assert.match(log, /^rm -rf --one-file-system -- \/srv\/quickwin\/bin\/quickwin-claude\.sh$/m);
    assert.ok(!/^sudo .*bin\/quickwin-claude/m.test(log), 'owner lines do not use sudo');
    assert.ok(!fs.existsSync(path.join(r.tree, 'srv/quickwin/maps')));
    assert.ok(!fs.existsSync(path.join(r.tree, 'srv/quickwin/work/ion')));
    assert.ok(!fs.existsSync(path.join(r.tree, 'srv/quickwin/bin/quickwin-claude.sh')));
  });

  it('leaves everything else in the tree alone', async () => {
    const r = rig();
    for (const keep of [
      'srv/quickwin/bin/friday-runner',
      'srv/quickwin/toolchains/node',
      'srv/quickwin/etc/gitconfig',
      'srv/quickwin/env/x',
      'srv/quickwin/runs/1',
      'srv/quickwin/work/other',
      'home/quickwin/.local/bin/other',
    ]) {
      mk(r, keep, 'file');
    }
    mk(r, 'srv/quickwin/maps');
    const { res } = await runScript(r, [
      'root /srv/quickwin/maps',
      'worker /srv/quickwin/work/ion',
      'owner /srv/quickwin/bin/quickwin-claude.sh',
    ]);
    assert.equal(res.code, 0, res.stderr);
    for (const keep of [
      'srv/quickwin/bin/friday-runner',
      'srv/quickwin/toolchains/node',
      'srv/quickwin/etc/gitconfig',
      'srv/quickwin/env/x',
      'srv/quickwin/runs/1',
      'srv/quickwin/work/other',
      'home/quickwin/.local/bin/other',
    ]) {
      assert.ok(fs.existsSync(path.join(r.tree, keep)), keep);
    }
  });

  it('removes a planted symlink itself and never follows it', async () => {
    const r = rig();
    const outside = path.join(r.dir, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'keep');
    mk(r, 'srv/quickwin/maps', 'link', outside);
    mk(r, 'srv/quickwin/work/ion', 'link', outside);
    mk(r, 'home/quickwin/.local/share/claude', 'link', outside);
    const { res } = await runScript(r, [
      'root /srv/quickwin/maps',
      'worker /srv/quickwin/work/ion',
      'worker /home/quickwin/.local/share/claude',
    ]);
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /removed \/srv\/quickwin\/maps/);
    assert.equal(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'keep');
    assert.equal(fs.lstatSync(path.join(r.tree, 'srv/quickwin/maps'), { throwIfNoEntry: false }), undefined);
    assert.equal(fs.lstatSync(path.join(r.tree, 'srv/quickwin/work/ion'), { throwIfNoEntry: false }), undefined);
  });

  it('removes a dangling symlink', async () => {
    const r = rig();
    mk(r, 'srv/quickwin/mirrors', 'link', '/nonexistent/target');
    const { res } = await runScript(r, ['root /srv/quickwin/mirrors']);
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /removed \/srv\/quickwin\/mirrors/);
  });

  const REFUSED: [string, string][] = [
    ['an absolute path outside the allowed folders', 'root /etc/passwd'],
    ['the filesystem root', 'root /'],
    ['the filesystem root as a worker', 'worker /'],
    ['the filesystem root as an owner', 'owner /'],
    ['/srv/quickwin itself', 'root /srv/quickwin'],
    ['/srv/quickwin with a trailing slash', 'root /srv/quickwin/'],
    ['/srv/quickwin as a worker', 'worker /srv/quickwin'],
    ['/home/quickwin itself', 'worker /home/quickwin'],
    ['dot-dot to leave the tree', 'root /srv/quickwin/../etc'],
    ['dot-dot as the whole name', 'root /srv/quickwin/..'],
    ['dot-dot after a legal name', 'root /srv/quickwin/maps/..'],
    ['dot-dot to reach a reserved name', 'root /srv/quickwin/mirrors/../bin'],
    ['dot-dot in a worker path', 'worker /srv/quickwin/work/../bin'],
    ['dot-dot in the worker home', 'worker /home/quickwin/.local/bin/claude/../../../.ssh'],
    ['dot-dot in an owner path', 'owner /srv/quickwin/bin/../etc'],
    ['dot-dot inside a name', 'root /srv/quickwin/a..b'],
    ['a nested root path', 'root /srv/quickwin/maps/sub'],
    ['the work folder itself as a worker', 'worker /srv/quickwin/work'],
    ['a nested worker clone path', 'worker /srv/quickwin/work/ion/sub'],
    ['an owner path in the worker kind', 'worker /srv/quickwin/bin/x'],
    ['a worker path in the owner kind', 'owner /srv/quickwin/work/ion'],
    ['an owner path in the root kind via bin', 'root /srv/quickwin/bin'],
    ['the owner folder itself', 'owner /srv/quickwin/bin'],
    ['a nested owner path', 'owner /srv/quickwin/bin/a/b'],
    ['an owner path outside bin', 'owner /srv/quickwin/etc/gitconfig'],
    ['a worker path elsewhere in the worker home', 'worker /home/quickwin/.ssh'],
    ['a worker path under .local but not claude', 'worker /home/quickwin/.local/bin/other'],
    ['a worker claude path with a suffix', 'worker /home/quickwin/.local/bin/claude/x'],
    ['an unknown kind', 'other /srv/quickwin/maps'],
    ['a line with no kind', '/srv/quickwin/maps'],
    ['a path with a space', 'root /srv/quickwin/my maps'],
    ['a glob', 'root /srv/quickwin/*'],
    ['a command substitution', 'root /srv/quickwin/$(id)'],
    ['a semicolon', 'root /srv/quickwin/maps;x'],
    ['a relative path', 'root srv/quickwin/maps'],
    ['a tilde path', 'worker ~quickwin/.local/bin/claude'],
    ['an uppercase kind', 'ROOT /srv/quickwin/maps'],
    ['a trailing-slash name', 'root /srv/quickwin/maps/'],
    ...['bin', 'toolchains', 'etc', 'env', 'runs', 'work'].map((n): [string, string] => [
      `the reserved root name ${n}`,
      `root /srv/quickwin/${n}`,
    ]),
  ];

  for (const [name, line] of REFUSED) {
    it(`exits 2 before removing anything for ${name}`, async () => {
      const r = rig();
      mk(r, 'srv/quickwin/maps');
      const { res, log } = await runScript(r, ['root /srv/quickwin/maps', line]);
      assert.equal(res.code, 2, res.stderr);
      assert.match(res.stderr, /refused list line/);
      assert.equal(log.includes('rm '), false, log);
      assert.ok(fs.existsSync(path.join(r.tree, 'srv/quickwin/maps/content')));
      assert.equal(res.stdout, '');
    });
  }

  it('refuses a bad line placed before good ones, and a bad line last', async () => {
    for (const lines of [
      ['root /etc', 'root /srv/quickwin/maps'],
      ['root /srv/quickwin/maps', 'root /srv/quickwin/mirrors', 'root /srv/quickwin/bin'],
    ]) {
      const r = rig();
      mk(r, 'srv/quickwin/maps');
      mk(r, 'srv/quickwin/mirrors');
      const { res, log } = await runScript(r, lines);
      assert.equal(res.code, 2);
      assert.equal(log.includes('rm '), false);
      assert.ok(fs.existsSync(path.join(r.tree, 'srv/quickwin/mirrors/content')));
    }
  });

  it('refuses a symlinked path that points into a reserved folder only by link, never by name', async () => {
    const r = rig();
    mk(r, 'srv/quickwin/toolchains/node', 'file');
    mk(r, 'srv/quickwin/maps', 'link', path.join(r.tree, 'srv/quickwin/toolchains'));
    const { res } = await runScript(r, ['root /srv/quickwin/maps']);
    assert.equal(res.code, 0, res.stderr);
    assert.ok(fs.existsSync(path.join(r.tree, 'srv/quickwin/toolchains/node')));
  });

  it('skips blank lines and accepts a last line with no newline', async () => {
    const r = rig();
    mk(r, 'srv/quickwin/maps');
    const list = path.join(r.dir, 'list.txt');
    fs.writeFileSync(list, '\n\nroot /srv/quickwin/maps');
    const res = await runCommand('bash', [SCRIPT, list], { env: r.env });
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /removed \/srv\/quickwin\/maps/);
  });

  it('refuses while quickwin has running processes, and removes nothing', async () => {
    const r = rig({ busy: true });
    mk(r, 'srv/quickwin/maps');
    const { res, log } = await runScript(r, ['root /srv/quickwin/maps']);
    assert.equal(res.code, 2);
    assert.match(res.stderr, /quickwin has running processes; pause Friday first/);
    assert.match(log, /pgrep -u quickwin/);
    assert.equal(log.includes('rm '), false);
    assert.ok(fs.existsSync(path.join(r.tree, 'srv/quickwin/maps/content')));
  });

  it('refuses when not run as mike', async () => {
    const r = rig({ user: 'root' });
    mk(r, 'srv/quickwin/maps');
    const { res, log } = await runScript(r, ['root /srv/quickwin/maps']);
    assert.equal(res.code, 2);
    assert.match(res.stderr, /run this as mike/);
    assert.equal(log.includes('rm '), false);
  });

  it('refuses without a list file or with a missing one', async () => {
    const r = rig();
    const none = await runCommand('bash', [SCRIPT], { env: r.env });
    assert.equal(none.code, 2);
    const missing = await runCommand('bash', [SCRIPT, path.join(r.dir, 'nope.txt')], { env: r.env });
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /usage/);
  });

  it('exits non-zero without removing more when a removal fails', async () => {
    const r = rig();
    mk(r, 'srv/quickwin/maps');
    mk(r, 'srv/quickwin/mirrors');
    fs.writeFileSync(path.join(r.bin, 'rm'), '#!/bin/bash\necho "rm $*" >> "$LOG"\nexit 1\n', { mode: 0o755 });
    const { res, log } = await runScript(r, ['root /srv/quickwin/maps', 'root /srv/quickwin/mirrors']);
    assert.notEqual(res.code, 0);
    assert.equal((log.match(/^sudo -n rm /gm) ?? []).length, 1);
    assert.ok(fs.existsSync(path.join(r.tree, 'srv/quickwin/mirrors/content')));
  });
});
