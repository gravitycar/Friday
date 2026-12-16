import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { runCommand, runCommandOk } from '../src/exec.js';
import { BARTLEBY_AGENT_PATH } from '../src/bartleby/layout.js';

const repoRoot = path.resolve(import.meta.dirname, '../../..');
const dir = path.join(repoRoot, 'bartleby');
const bin = path.join(dir, 'bin');

function allScripts(): string[] {
  const top = fs.readdirSync(dir).filter((f) => f.endsWith('.sh'));
  return [...top.map((f) => path.join(dir, f)), ...fs.readdirSync(bin).map((f) => path.join(bin, f))];
}

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'friday-bartleby-'));
}

const HELPER = path.join(bin, 'git-credential-gitlab-read');
const FIXTURE_TOKEN = 'glpat-test-fixture'; // gitleaks:allow

describe('bartleby scripts', () => {
  it('parse cleanly', async (t) => {
    for (const f of allScripts()) {
      const shell = fs.readFileSync(f, 'utf8').startsWith('#!/bin/sh') ? 'sh' : 'bash';
      const r = await runCommand(shell, ['-n', f]);
      assert.equal(r.code, 0, `${f}: ${r.stderr}`);
    }
    const probe = await runCommand('shellcheck', ['--version']);
    if (probe.spawnError) {
      t.diagnostic('shellcheck is not installed; skipped');
      return;
    }
    for (const f of allScripts()) {
      const r = await runCommand('shellcheck', ['-x', f]);
      assert.equal(r.code, 0, `${f}: ${r.stdout}`);
    }
  });

  it('carry none of the shared-write patterns from before', () => {
    for (const f of allScripts()) {
      const text = fs.readFileSync(f, 'utf8');
      assert.ok(!text.includes('umask 002'), f);
      assert.ok(!text.includes('g+rwX'), f);
      assert.ok(!text.includes('safe.directory'), f);
      assert.ok(!/\bglab\b/.test(text), f);
      assert.ok(!text.includes('/srv/quickwin/mirrors'), f);
      for (const line of text.split('\n')) {
        if (line.includes('2770')) assert.ok(line.includes('/work'), `${f}: ${line}`);
      }
    }
  });

  it('pass -n on every ssh line of the Mac driver', () => {
    const lines = fs
      .readFileSync(path.join(dir, 'provision.sh'), 'utf8')
      .split('\n')
      .filter((l) => /^\s*ssh\s/.test(l));
    assert.ok(lines.length > 0);
    for (const l of lines) assert.match(l, /^\s*ssh -n /);
  });

  it('write a gitconfig that never opens an editor', () => {
    const text = fs.readFileSync(path.join(dir, 'setup-quickwin-tools.sh'), 'utf8');
    assert.ok(text.includes('editor = true'));
    assert.ok(text.includes('git-credential-gitlab-read /home/quickwin/.gitlab-read-token'));
  });

  it('refuse the root step for a normal user', async () => {
    if (process.getuid?.() === 0) return;
    const r = await runCommand('bash', [path.join(dir, 'setup-quickwin-user.sh')]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /must run as root/);
  });

  describe('quickwin uid move', () => {
    const text = fs.readFileSync(path.join(dir, 'setup-quickwin-user.sh'), 'utf8');

    it('creates a new quickwin at uid and gid 61001', () => {
      assert.ok(text.includes('QW_ID=61001'));
      assert.match(text, /addgroup --gid "\$QW_ID"/);
      assert.match(text, /adduser .*--uid "\$QW_ID"/);
    });

    it('moves an existing quickwin only after refusing while it has host processes or a Resume session', () => {
      assert.ok(text.indexOf('refuse_if_busy "$cur_uid"') < text.indexOf('groupmod -g'));
      assert.ok(text.indexOf('groupmod -g') < text.indexOf('usermod -u "$QW_ID" -g "$QW_ID"'));
      assert.ok(text.includes('FRIDAY_RESUME='));
      assert.ok(text.includes('/proc/1/ns/pid'));
    });

    it('records the old ids in a root-only state file before the first change and deletes it only after both re-owns', () => {
      assert.ok(text.includes('STATE=$STATE_DIR/quickwin-uid-move'));
      assert.ok(text.includes('install -d -o root -g root -m 0700 "$STATE_DIR"'));
      assert.ok(text.includes('umask 077'));
      assert.ok(text.includes('[ ! -L "$STATE" ]'));
      const write = text.indexOf('write_state "$old_uid" "$old_gid"');
      assert.ok(write > 0 && write < text.indexOf('groupmod -g "$QW_ID"'));
      const uidStep = text.indexOf('reown -uid "$old_uid" chown');
      const gidStep = text.indexOf('reown -gid "$old_gid" chgrp');
      const remove = text.indexOf('rm -f "$STATE"');
      assert.ok(uidStep > 0 && gidStep > uidStep && remove > gidStep);
      assert.ok(text.indexOf('if [ -e "$STATE" ] || [ "$cur_uid"') > 0);
      const ready = text.indexOf('echo "quickwin is ready:"');
      assert.ok(text.lastIndexOf('[ ! -e "$STATE" ]', ready) > text.indexOf('loginctl'));
    });

    it('counts a process as a container only on cgroup evidence or a foreign PID namespace in the host user namespace', () => {
      assert.ok(text.includes("CONTAINER_CGROUP='kubepods|docker|containerd|libpod|crio'"));
      assert.ok(text.includes('/proc/1/ns/user'));
      assert.ok(text.includes('"$uns" = "$host_user_ns"'));
    });

    it('refuses to move while anything is mounted inside quickwin folders', () => {
      assert.ok(text.includes('findmnt -rn -o TARGET,SOURCE'));
      assert.ok(text.indexOf('refuse_if_mounted\n') < text.indexOf('groupmod -g "$QW_ID"'));
    });

    it('stops provisioning with a clear message when the ssh login lacks the new group, and stages env files atomically', () => {
      const remote = fs.readFileSync(path.join(dir, 'provision-remote.sh'), 'utf8');
      assert.ok(remote.includes("quickwin's group ID changed; run bartleby/provision.sh again"));
      assert.ok(remote.indexOf('id -G') < remote.indexOf('setup-quickwin-tools.sh'));
      const repos = fs.readFileSync(path.join(dir, 'setup-quickwin-repos.sh'), 'utf8');
      assert.ok(repos.includes('"$dest.new"') && repos.includes('mv -f "$dest.new" "$dest"'));
    });

    it('re-owns only quickwin home and the quickwin tree, on one filesystem, by old uid and gid', () => {
      assert.ok(text.includes('for r in "$HOME_ROOT" "$ROOT"'));
      assert.ok(text.includes('find "$r" -xdev "$flag" "$old" -exec "$cmd" -h "$QW_ID" {} +'));
      assert.ok(text.includes('reown -uid "$old_uid" chown'));
      assert.ok(text.includes('reown -gid "$old_gid" chgrp'));
      assert.ok(!/find\s+\/(\s|var|srv\s)/.test(text));
    });

    it('reruns the tree step after the move and hardcodes no 1001', () => {
      assert.ok(text.indexOf('usermod -u') < text.indexOf('secure-quickwin-trees.sh'));
      for (const f of allScripts()) assert.ok(!/\b1001\b/.test(fs.readFileSync(f, 'utf8')), f);
    });

    it('stages the process table reader with both bundles', () => {
      const prov = fs.readFileSync(path.join(dir, 'provision.sh'), 'utf8');
      assert.equal(prov.split('proc-table.js').length - 1, 2);
    });
  });

  describe('credential helper', () => {
    function tokenFile(): string {
      const f = path.join(tmp(), 'token');
      fs.writeFileSync(f, FIXTURE_TOKEN + '\n');
      return f;
    }

    it('answers for gitlab.com', async () => {
      const r = await runCommand('sh', [HELPER, tokenFile(), 'get'], {
        input: 'protocol=https\nhost=gitlab.com\n\n',
      });
      assert.equal(r.code, 0);
      assert.equal(r.stdout, `username=quickwin\npassword=${FIXTURE_TOKEN}\n`);
    });

    it('ignores other hosts', async () => {
      const r = await runCommand('sh', [HELPER, tokenFile(), 'get'], { input: 'protocol=https\nhost=github.com\n\n' });
      assert.equal(r.code, 0);
      assert.equal(r.stdout, '');
    });

    it('ignores store and erase', async () => {
      for (const op of ['store', 'erase']) {
        const r = await runCommand('sh', [HELPER, tokenFile(), op], { input: 'protocol=https\nhost=gitlab.com\n\n' });
        assert.equal(r.code, 0);
        assert.equal(r.stdout, '');
      }
    });

    it('fails and names the path when the token file is missing', async () => {
      const missing = path.join(tmp(), 'nope');
      const r = await runCommand('sh', [HELPER, missing, 'get'], { input: 'protocol=https\nhost=gitlab.com\n\n' });
      assert.equal(r.code, 1);
      assert.ok(r.stderr.includes(missing));
      assert.equal(r.stdout, '');
    });
  });

  describe('resync guard', () => {
    const RESYNC = path.join(bin, 'quickwin-resync-ion.sh');

    function stubs(idUser: string | null): { bin: string; marker: string } {
      const d = tmp();
      const marker = path.join(d, 'yarn-ran');
      fs.writeFileSync(path.join(d, 'yarn'), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
      if (idUser) {
        fs.writeFileSync(path.join(d, 'id'), `#!/bin/sh\necho ${idUser}\n`, { mode: 0o755 });
      }
      return { bin: d, marker };
    }

    it('refuses to run as anyone but quickwin', async () => {
      const s = stubs('mike');
      const cwd = tmp();
      await runCommandOk('git', ['init', '-q'], { cwd });
      const r = await runCommand('bash', [RESYNC], {
        cwd,
        env: { ...process.env, PATH: `${s.bin}:${process.env.PATH}` },
      });
      assert.equal(r.code, 2);
      assert.match(r.stderr, /runs only as quickwin/);
      assert.ok(!fs.existsSync(s.marker));
    });

    it('refuses a folder outside the work area', async () => {
      const s = stubs('quickwin');
      const cwd = tmp();
      await runCommandOk('git', ['init', '-q'], { cwd });
      const r = await runCommand('bash', [RESYNC], {
        cwd,
        env: { ...process.env, PATH: `${s.bin}:${process.env.PATH}` },
      });
      assert.equal(r.code, 2);
      assert.match(r.stderr, /not a clone under \/srv\/quickwin\/work\//);
      assert.ok(!fs.existsSync(s.marker));
    });

    it('refuses a folder that is not a git checkout', async () => {
      const s = stubs('quickwin');
      const r = await runCommand('bash', [RESYNC], {
        cwd: tmp(),
        env: { ...process.env, PATH: `${s.bin}:${process.env.PATH}`, GIT_CEILING_DIRECTORIES: os.tmpdir() },
      });
      assert.equal(r.code, 2);
      assert.match(r.stderr, /not inside a git checkout/);
      assert.ok(!fs.existsSync(s.marker));
    });
  });

  describe('profile helper', () => {
    const PROFILE = path.join(bin, 'quickwin-profile.sh');
    const OLD = [
      'export FOO=1',
      '# --- friday quickwin ---',
      'export PATH="/srv/quickwin/bin:$HOME/.local/bin:$PATH"',
      'export CLAUDE_CODE_OAUTH_TOKEN="$(cat "$HOME/.claude-oauth-token")"',
      'export NPM_READ_TOKEN=unused',
      'export BAR=2',
      '',
    ].join('\n');

    async function run(home: string): Promise<void> {
      const r = await runCommand('bash', [PROFILE], { env: { ...process.env, HOME: home } });
      assert.equal(r.code, 0, r.stderr);
    }

    it('replaces the old block with the new one and is safe to rerun', async () => {
      const home = tmp();
      fs.writeFileSync(path.join(home, '.profile'), OLD);
      await run(home);
      const once = fs.readFileSync(path.join(home, '.profile'), 'utf8');
      await run(home);
      assert.equal(fs.readFileSync(path.join(home, '.profile'), 'utf8'), once);
      assert.ok(once.includes('export FOO=1') && once.includes('export BAR=2'));
      assert.ok(!once.includes('friday quickwin'));
      assert.ok(!once.includes('NPM_READ_TOKEN'));
      assert.ok(once.includes(`export PATH="${BARTLEBY_AGENT_PATH}"`));
      assert.equal(once.split('# --- friday v1 ---').length, 2);
    });

    it('creates the profile when none exists', async () => {
      const home = tmp();
      await run(home);
      assert.ok(fs.readFileSync(path.join(home, '.profile'), 'utf8').includes('# --- end friday v1 ---'));
    });

    it('fails and leaves the profile alone when a block has no end', async () => {
      const home = tmp();
      const text = '# --- friday v1 ---\nexport X=1\n';
      fs.writeFileSync(path.join(home, '.profile'), text);
      const r = await runCommand('bash', [PROFILE], { env: { ...process.env, HOME: home } });
      assert.equal(r.code, 1);
      assert.equal(fs.readFileSync(path.join(home, '.profile'), 'utf8'), text);
    });
  });
});
