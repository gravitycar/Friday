import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { runCommand } from '../src/exec.js';

const repoRoot = path.resolve(import.meta.dirname, '../../..');
const SCRIPT = path.join(repoRoot, 'bartleby', 'secure-quickwin-trees.sh');

interface Rig {
  base: string;
  root: string;
  victim: string;
  log: string;
  run(opts?: { trusted?: boolean; foreign?: string[] }): Promise<{ code: number; stderr: string }>;
  logLines(): string[];
}

function exe(file: string, body: string): void {
  fs.writeFileSync(file, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
}

function rig(): Rig {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-trees-')));
  const root = path.join(base, 'srv-quickwin');
  const victim = path.join(base, 'etc-cron.d');
  const fake = path.join(base, 'fakes');
  const log = path.join(base, 'calls.log');
  fs.mkdirSync(root);
  fs.mkdirSync(victim);
  fs.mkdirSync(fake);
  fs.writeFileSync(log, '');
  exe(path.join(fake, 'id'), 'echo 0');
  exe(path.join(fake, 'chown'), 'echo "chown $*" >> "$FAKE_LOG"');
  exe(path.join(fake, 'pkill'), 'echo "pkill $*" >> "$FAKE_LOG"');
  exe(
    path.join(fake, 'install'),
    'echo "install $*" >> "$FAKE_LOG"\nwhile [ "$#" -gt 0 ]; do case $1 in -o|-g|-m) shift 2 ;; -d) shift ;; *) mkdir -p "$1"; shift ;; esac; done',
  );
  exe(
    path.join(fake, 'find'),
    [
      'args=" $* "',
      'case $args in',
      '  *" -gid "*) [ "$FAKE_TRUSTED" = 1 ] && echo "$1"; exit 0 ;;',
      '  *" -user "*)',
      '    depth=(); case $args in *" -maxdepth 0 "*) depth=(-maxdepth 0) ;; esac',
      '    for hit in $(/usr/bin/find "$1" "${depth[@]}" -print); do',
      '      for f in $FAKE_FOREIGN; do case $hit in "$f"*) echo "$hit"; exit 0 ;; esac; done',
      '    done; exit 0 ;;',
      'esac',
      'exec /usr/bin/find "$@"',
    ].join('\n'),
  );
  return {
    base,
    root,
    victim,
    log,
    logLines: () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean),
    async run(opts = {}) {
      const r = await runCommand('bash', [SCRIPT, '--root', root], {
        env: {
          ...process.env,
          PATH: `${fake}:${process.env.PATH ?? ''}`,
          FAKE_LOG: log,
          FAKE_TRUSTED: opts.trusted === false ? '0' : '1',
          FAKE_FOREIGN: (opts.foreign ?? []).join(' '),
        },
      });
      return { code: r.code, stderr: r.stderr };
    },
  };
}

function populate(r: Rig): void {
  for (const t of ['bin', 'toolchains', 'etc', 'env', 'runs', 'work']) fs.mkdirSync(path.join(r.root, t));
  fs.mkdirSync(path.join(r.root, 'toolchains', 'node-22.23.4', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(r.root, 'toolchains', 'node-22.23.4', 'bin', 'node'), 'node');
  fs.writeFileSync(path.join(r.root, 'etc', 'gitconfig'), 'x');
  fs.writeFileSync(path.join(r.root, 'bin', 'quickwin-claude.sh'), 'poc');
}

function setAside(r: Rig): string[] {
  return fs
    .readdirSync(r.root)
    .filter((n) => n.startsWith('quarantine.'))
    .flatMap((d) => fs.readdirSync(path.join(r.root, d)));
}

const touchesVictim = (r: Rig): boolean => r.logLines().some((l) => l.includes(r.victim));

describe('quickwin tree provisioning', () => {
  for (const name of ['work', 'env', 'bin']) {
    it(`refuses a symlinked ${name} folder before touching its target`, async () => {
      const r = rig();
      populate(r);
      fs.rmSync(path.join(r.root, name), { recursive: true, force: true });
      fs.symlinkSync(r.victim, path.join(r.root, name));
      const res = await r.run();
      assert.equal(res.code, 1);
      assert.match(res.stderr, /is a symlink/);
      assert.ok(!touchesVictim(r));
      assert.ok(!r.logLines().some((l) => l.startsWith('chown')));
    });
  }

  it('refuses when the root folder itself is a symlink', async () => {
    const r = rig();
    fs.rmSync(r.root, { recursive: true });
    fs.symlinkSync(r.victim, r.root);
    const res = await r.run();
    assert.equal(res.code, 1);
    assert.ok(r.logLines().length === 0);
  });

  it('stops the worker processes before changing anything', async () => {
    const r = rig();
    populate(r);
    await r.run();
    const lines = r.logLines();
    assert.equal(lines[0], 'pkill -u quickwin');
    assert.ok(lines.indexOf('pkill -KILL -u quickwin') < lines.findIndex((l) => l.startsWith('install')));
  });

  it('leaves a trusted, mike-owned layout in place and adopts it', async () => {
    const r = rig();
    populate(r);
    const res = await r.run();
    assert.equal(res.code, 0, res.stderr);
    assert.ok(fs.existsSync(path.join(r.root, 'toolchains', 'node-22.23.4', 'bin', 'node')));
    assert.ok(fs.existsSync(path.join(r.root, 'etc', 'gitconfig')));
    assert.deepEqual(setAside(r), []);
    assert.ok(r.logLines().some((l) => l === `chown -hR mike:mike ${path.join(r.root, 'toolchains')}`));
    assert.ok(r.logLines().some((l) => l === `chown -hR mike:quickwin ${path.join(r.root, 'runs')}`));
  });

  it('sets aside the toolchains and etc when the root folder was not root-owned', async () => {
    const r = rig();
    populate(r);
    const res = await r.run({ trusted: false });
    assert.equal(res.code, 0, res.stderr);
    assert.ok(!fs.existsSync(path.join(r.root, 'toolchains', 'node-22.23.4')));
    assert.ok(!fs.existsSync(path.join(r.root, 'etc', 'gitconfig')));
    const moved = setAside(r);
    assert.ok(moved.some((n) => n.endsWith('-toolchains')));
    assert.ok(moved.some((n) => n.endsWith('-etc')));
    assert.ok(fs.existsSync(path.join(r.root, 'bin', 'quickwin-claude.sh')));
  });

  it('sets aside a toolchains tree holding a file owned by someone else', async () => {
    const r = rig();
    populate(r);
    const planted = path.join(r.root, 'toolchains', 'node-22.23.4', 'bin', 'node');
    const res = await r.run({ foreign: [planted] });
    assert.equal(res.code, 0, res.stderr);
    assert.ok(!fs.existsSync(planted));
    const moved = setAside(r);
    assert.ok(moved.some((n) => n.endsWith('-toolchains')));
    assert.ok(fs.existsSync(path.join(r.root, 'etc', 'gitconfig')));
  });

  it('sets aside a foreign folder or symlink in bin and keeps plain files', async () => {
    const r = rig();
    populate(r);
    fs.mkdirSync(path.join(r.root, 'bin', 'audit'));
    fs.symlinkSync(r.victim, path.join(r.root, 'bin', 'tool'));
    const res = await r.run({
      foreign: [path.join(r.root, 'bin', 'audit'), path.join(r.root, 'bin', 'tool')],
    });
    assert.equal(res.code, 0, res.stderr);
    assert.ok(!fs.existsSync(path.join(r.root, 'bin', 'audit')));
    assert.ok(!fs.existsSync(path.join(r.root, 'bin', 'tool')));
    assert.ok(fs.existsSync(path.join(r.root, 'bin', 'quickwin-claude.sh')));
    assert.ok(fs.existsSync(r.victim));
    assert.ok(!touchesVictim(r));
  });

  it('sets aside a bin folder that is itself foreign-owned', async () => {
    const r = rig();
    populate(r);
    const res = await r.run({ foreign: [path.join(r.root, 'bin')] });
    assert.equal(res.code, 0, res.stderr);
    assert.ok(setAside(r).some((n) => n.endsWith('-bin')));
  });

  it('makes a fresh root-only quarantine folder each run', async () => {
    const r = rig();
    populate(r);
    await r.run({ trusted: false });
    fs.mkdirSync(path.join(r.root, 'toolchains', 'node-22.23.4', 'bin'), { recursive: true });
    await r.run({ trusted: false });
    const fresh = fs.readdirSync(r.root).filter((n) => n.startsWith('quarantine.'));
    assert.equal(fresh.length, 2);
    for (const d of fresh) assert.equal(fs.statSync(path.join(r.root, d)).mode & 0o777, 0o700);
  });

  it('never writes into an old quarantine folder when the root was trusted', async () => {
    const r = rig();
    populate(r);
    fs.mkdirSync(path.join(r.root, 'quarantine'));
    fs.writeFileSync(path.join(r.root, 'quarantine', 'old.txt'), 'old');
    const res = await r.run({ foreign: [path.join(r.root, 'etc')] });
    assert.equal(res.code, 0, res.stderr);
    assert.deepEqual(fs.readdirSync(path.join(r.root, 'quarantine')), ['old.txt']);
    assert.ok(setAside(r).some((n) => n.endsWith('-etc')));
  });

  it('moves an untrusted old quarantine folder aside whole', async () => {
    const r = rig();
    populate(r);
    fs.mkdirSync(path.join(r.root, 'quarantine'));
    fs.writeFileSync(path.join(r.root, 'quarantine', 'planted.txt'), 'x');
    const res = await r.run({ trusted: false });
    assert.equal(res.code, 0, res.stderr);
    assert.ok(!fs.existsSync(path.join(r.root, 'quarantine')));
    const fresh = fs.readdirSync(r.root).filter((n) => n.startsWith('quarantine.'));
    assert.equal(fresh.length, 1);
    const dir = path.join(r.root, fresh[0] ?? '');
    const old = fs.readdirSync(dir).find((n) => n.endsWith('-quarantine')) ?? '';
    assert.ok(old);
    assert.deepEqual(fs.readdirSync(path.join(dir, old)), ['planted.txt']);
  });

  it('moves an untrusted old quarantine symlink aside without following it', async () => {
    const r = rig();
    populate(r);
    fs.symlinkSync(r.victim, path.join(r.root, 'quarantine'));
    const res = await r.run({ trusted: false });
    assert.equal(res.code, 0, res.stderr);
    assert.ok(!fs.existsSync(path.join(r.root, 'quarantine')));
    const fresh = fs.readdirSync(r.root).filter((n) => n.startsWith('quarantine.'));
    const link = path.join(r.root, fresh[0] ?? '', '1-quarantine');
    assert.ok(fs.lstatSync(link).isSymbolicLink());
    assert.deepEqual(fs.readdirSync(r.victim), []);
    assert.ok(!touchesVictim(r));
  });

  it('refuses a move whose destination already exists', async () => {
    const r = rig();
    populate(r);
    const taken = path.join(r.base, 'taken');
    fs.mkdirSync(taken);
    fs.writeFileSync(path.join(taken, '1-toolchains'), 'precious');
    exe(path.join(r.base, 'fakes', 'mktemp'), `echo ${taken}`);
    const res = await r.run({ trusted: false });
    assert.equal(res.code, 1);
    assert.match(res.stderr, /already exists/);
    assert.equal(fs.readFileSync(path.join(taken, '1-toolchains'), 'utf8'), 'precious');
    assert.ok(fs.existsSync(path.join(r.root, 'toolchains', 'node-22.23.4', 'bin', 'node')));
  });
});

interface Sandbox {
  base: string;
  root: string;
  home: string;
  stage: string;
  log: string;
  fake: string;
  rewrite(script: string, extra?: Record<string, string>): string;
  bash(file: string, args: string[], env?: Record<string, string>): Promise<{ code: number; stderr: string }>;
  logLines(): string[];
}

function sandbox(): Sandbox {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-prov-')));
  const root = path.join(base, 'srv-quickwin');
  const home = path.join(base, 'home');
  const stage = path.join(home, '.friday-provision');
  const fake = path.join(base, 'fakes');
  const log = path.join(base, 'calls.log');
  for (const d of [root, home, stage, fake]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(log, '');
  exe(path.join(fake, 'sudo'), 'echo "sudo $*" >> "$FAKE_LOG"');
  exe(
    path.join(fake, 'install'),
    'if [ "$1" = -D ]; then shift; mode=; [ "$1" = -m ] && { mode=$2; shift 2; }; mkdir -p "$(dirname "$2")"; cp "$1" "$2"; [ -n "$mode" ] && chmod "$mode" "$2"; exit 0; fi\nexec /usr/bin/install "$@"',
  );
  exe(path.join(fake, 'cmp'), 'echo "cmp $*" >> "$FAKE_LOG"\nexec /usr/bin/cmp "$@"');
  return {
    base,
    root,
    home,
    stage,
    log,
    fake,
    logLines: () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean),
    rewrite(script, extra = {}) {
      let text = fs.readFileSync(path.join(repoRoot, 'bartleby', script), 'utf8');
      for (const [from, to] of Object.entries(extra)) text = text.replaceAll(from, to);
      text = text.replaceAll('/srv/quickwin', root).replaceAll('/home/quickwin', path.join(base, 'qhome'));
      const out = path.join(base, `rewritten-${script}`);
      fs.writeFileSync(out, text, { mode: 0o755 });
      return out;
    },
    async bash(file, args, env = {}) {
      const r = await runCommand('bash', [file, ...args], {
        env: {
          ...process.env,
          HOME: home,
          PATH: `${fake}:${process.env.PATH ?? ''}`,
          FAKE_LOG: log,
          ...env,
        },
      });
      return { code: r.code, stderr: r.stderr };
    },
  };
}

function seedToolchains(sb: Sandbox, nodeBody: string): { nodeSrc: string } {
  const nodeSrc = path.join(sb.home, '.asdf', 'installs', 'nodejs', '22.23.4');
  const goSrc = path.join(sb.home, '.asdf', 'installs', 'golang', '1.26.10', 'go');
  for (const [dir, name] of [
    [nodeSrc, 'node'],
    [goSrc, 'go'],
  ] as const) {
    fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
    exe(path.join(dir, 'bin', name), nodeBody);
  }
  exe(path.join(nodeSrc, 'bin', 'corepack'), 'exit 0');
  const claudeDir = path.join(sb.base, 'mine');
  fs.mkdirSync(claudeDir);
  exe(path.join(claudeDir, 'claude'), 'echo claude-1.0');
  fs.mkdirSync(path.join(sb.root, 'toolchains'), { recursive: true });
  fs.mkdirSync(path.join(sb.root, 'etc'), { recursive: true });
  return { nodeSrc };
}

const TOOLS_ARGS = ['--git-name', 'Test User', '--git-email', 'test@example.com'];

describe('setup-quickwin-tools against a temp tree', () => {
  const run = (sb: Sandbox) =>
    sb.bash(sb.rewrite('setup-quickwin-tools.sh'), TOOLS_ARGS, {
      PATH: `${sb.fake}:${path.join(sb.base, 'mine')}:${process.env.PATH ?? ''}`,
    });

  it('copies the toolchains and the Claude binary on a fresh tree', async () => {
    const sb = sandbox();
    seedToolchains(sb, 'echo v1');
    const res = await run(sb);
    assert.equal(res.code, 0, res.stderr);
    const node = path.join(sb.root, 'toolchains', 'node-22.23.4', 'bin', 'node');
    assert.ok(fs.existsSync(node));
    assert.ok(fs.existsSync(path.join(sb.root, 'toolchains', 'go-1.26.10', 'bin', 'go')));
    assert.ok(fs.existsSync(path.join(sb.root, 'toolchains', 'claude', 'bin', 'claude')));
    assert.match(fs.readFileSync(path.join(sb.root, 'etc', 'gitconfig'), 'utf8'), /editor = true/);
  });

  it('leaves an identical installed toolchain untouched', async () => {
    const sb = sandbox();
    seedToolchains(sb, 'echo v1');
    assert.equal((await run(sb)).code, 0);
    const keep = path.join(sb.root, 'toolchains', 'node-22.23.4', 'keep-me');
    fs.writeFileSync(keep, 'x');
    fs.writeFileSync(sb.log, '');
    const res = await run(sb);
    assert.equal(res.code, 0, res.stderr);
    assert.ok(fs.existsSync(keep));
    assert.ok(sb.logLines().some((l) => l.startsWith('cmp -s ')));
  });

  it('replaces an installed toolchain whose binary differs from the source', async () => {
    const sb = sandbox();
    seedToolchains(sb, 'echo v1');
    assert.equal((await run(sb)).code, 0);
    const dest = path.join(sb.root, 'toolchains', 'node-22.23.4');
    fs.writeFileSync(path.join(dest, 'planted'), 'evil');
    fs.chmodSync(path.join(dest, 'bin'), 0o755);
    fs.writeFileSync(path.join(dest, 'bin', 'node'), '#!/bin/bash\necho tampered\n', { mode: 0o755 });
    const res = await run(sb);
    assert.equal(res.code, 0, res.stderr);
    assert.ok(!fs.existsSync(path.join(dest, 'planted')));
    assert.match(fs.readFileSync(path.join(dest, 'bin', 'node'), 'utf8'), /echo v1/);
  });

  for (const link of ['claude', path.join('claude', 'bin')]) {
    it(`refuses a symlinked toolchains/${link} before installing Claude`, async () => {
      const sb = sandbox();
      seedToolchains(sb, 'echo v1');
      const victim = path.join(sb.base, 'victim');
      fs.mkdirSync(path.join(victim, 'bin'), { recursive: true });
      const target = path.join(sb.root, 'toolchains', link);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.symlinkSync(link === 'claude' ? victim : path.join(victim, 'bin'), target);
      const res = await run(sb);
      assert.equal(res.code, 1);
      assert.match(res.stderr, /is a symlink/);
      assert.deepEqual(fs.readdirSync(path.join(victim, 'bin')), []);
    });
  }
});

describe('provision-remote against a temp tree', () => {
  function stageFiles(sb: Sandbox): void {
    fs.mkdirSync(path.join(sb.stage, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(sb.stage, 'audit'));
    fs.mkdirSync(path.join(sb.stage, 'runner'));
    fs.writeFileSync(path.join(sb.stage, 'runner', 'runner.js'), 'js');
    exe(path.join(sb.stage, 'bin', 'ownership-audit.sh'), 'exit 0');
    fs.writeFileSync(path.join(sb.stage, 'audit', 'ownership-audit.js'), 'js');
    for (const n of ['setup-quickwin-tools.sh', 'setup-quickwin-repos.sh', 'setup-quickwin-user.sh'])
      exe(path.join(sb.stage, n), 'echo "step $0" >> "$FAKE_LOG"');
    fs.mkdirSync(path.join(sb.root, 'bin'), { recursive: true });
    exe(path.join(sb.fake, 'getent'), 'echo "quickwin:x:61001:"');
    exe(
      path.join(sb.fake, 'id'),
      'if [ "$1" = -G ]; then echo "${FAKE_GROUPS:-1000 61001}"; exit 0; fi\nexec /usr/bin/id "$@"',
    );
  }
  const args = ['--git-name', 'Test User', '--git-email', 'test@example.com'];

  it('stops with a re-login message when the ssh login lacks the new quickwin group', async () => {
    const sb = sandbox();
    stageFiles(sb);
    const res = await sb.bash(sb.rewrite('provision-remote.sh'), args, { FAKE_GROUPS: '1000 1001' });
    assert.equal(res.code, 1);
    assert.match(res.stderr, /quickwin's group ID changed; run bartleby\/provision\.sh again/);
    assert.ok(!sb.logLines().some((l) => l.includes('setup-quickwin-tools.sh')));
  });

  it('installs the audit folder when it is absent', async () => {
    const sb = sandbox();
    stageFiles(sb);
    const res = await sb.bash(sb.rewrite('provision-remote.sh'), args);
    assert.equal(res.code, 0, res.stderr);
    assert.ok(fs.existsSync(path.join(sb.root, 'bin', 'audit', 'ownership-audit.js')));
  });

  it('refuses a symlinked bin/audit before writing through it', async () => {
    const sb = sandbox();
    stageFiles(sb);
    const victim = path.join(sb.base, 'victim');
    fs.mkdirSync(victim);
    fs.symlinkSync(victim, path.join(sb.root, 'bin', 'audit'));
    const res = await sb.bash(sb.rewrite('provision-remote.sh'), args);
    assert.equal(res.code, 1);
    assert.match(res.stderr, /symlink or not owned/);
    assert.deepEqual(fs.readdirSync(victim), []);
    assert.ok(!sb.logLines().some((l) => l.includes('setup-quickwin-tools')));
  });

  it('refuses a bin/audit owned by someone else', async (t) => {
    if (process.getuid?.() === 0) return t.skip('running as root');
    const sb = sandbox();
    stageFiles(sb);
    const res = await sb.bash(sb.rewrite('provision-remote.sh', { '/srv/quickwin/bin/audit': '/usr' }), args);
    assert.equal(res.code, 1);
    assert.match(res.stderr, /symlink or not owned/);
  });
});
