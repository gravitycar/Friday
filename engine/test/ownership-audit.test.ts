import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  type AuditFs,
  type AuditProbe,
  type Finding,
  type FsNode,
  type Principal,
  crontabSpoolPath,
  formatReport,
  main,
  runAudit,
  searchableBy,
  writableBy,
} from '../src/bartleby/ownership-audit.js';

const MIKE: Principal = { name: 'mike', uid: 1000, gids: [1000, 1001] };
const QW: Principal = { name: 'quickwin', uid: 1001, gids: [1001] };
const GROUPS: Record<number, string> = { 0: 'root', 1000: 'mike', 1001: 'quickwin', 998: 'docker' };

function node(uid: number, gid: number, mode: number, kind: FsNode['kind'] = 'file', dev = 1): FsNode {
  return { uid, gid, mode, dev, kind };
}

class FakeFs implements AuditFs {
  readonly nodes = new Map<string, FsNode>();
  readonly links = new Map<string, string>();
  readonly targetText = new Map<string, string>();

  put(p: string, n: FsNode): this {
    this.nodes.set(p, n);
    return this;
  }
  dir(p: string, uid = 0, gid = 0, mode = 0o755, dev = 1): this {
    return this.put(p, node(uid, gid, mode, 'dir', dev));
  }
  lstat(p: string): FsNode | null {
    return this.nodes.get(p) ?? null;
  }
  readdir(p: string): string[] {
    const prefix = p === '/' ? '/' : p + '/';
    const names = new Set<string>();
    for (const k of this.nodes.keys()) {
      if (k.startsWith(prefix) && k !== p) names.add(k.slice(prefix.length).split('/')[0] ?? '');
    }
    return [...names];
  }
  readlink(p: string): string | null {
    return this.targetText.get(p) ?? this.links.get(p) ?? null;
  }
  realpath(p: string): string | null {
    return this.links.get(p) ?? (this.nodes.has(p) ? p : null);
  }
}

function cleanFs(): FakeFs {
  const f = new FakeFs();
  f.dir('/').dir('/srv').dir('/srv/quickwin').dir('/home').dir('/usr').dir('/usr/local').dir('/usr/local/bin');
  f.dir('/srv/quickwin/bin', 1000, 1000)
    .dir('/srv/quickwin/toolchains', 1000, 1000)
    .dir('/srv/quickwin/etc', 1000, 1000);
  f.dir('/srv/quickwin/env', 1000, 1001, 0o750).dir('/srv/quickwin/runs', 1000, 1001, 0o750);
  f.dir('/home/mike', 1000, 1000, 0o755);
  f.put('/srv/quickwin/etc/gitconfig', node(1000, 1000, 0o644));
  f.put('/home/mike/.gitconfig', node(1000, 1000, 0o644));
  f.put('/home/mike/.bashrc', node(1000, 1000, 0o644));
  return f;
}

function cleanProbe(over: Partial<AuditProbe> = {}): AuditProbe {
  return {
    principal: (u) => (u === 'mike' ? MIKE : QW),
    groupName: (g) => GROUPS[g] ?? String(g),
    aclPaths: () => [],
    canWrite: () => false,
    canSearch: () => false,
    sudoRights: () => 'User quickwin is not allowed to run sudo on bartleby.',
    lingerOn: () => false,
    cronDenied: () => true,
    hasCrontab: () => false,
    secretFile: (p) =>
      p === '/home/quickwin/.gitlab-read-token' || p === '/home/quickwin/.claude-oauth-token'
        ? { owner: 'quickwin', mode: 0o600 }
        : null,
    processes: () => ({ host: [], container: [] }),
    gitConfigFiles: () => ['/home/mike/.gitconfig'],
    ownerPath: () => ['/usr/local/bin'],
    ...over,
  };
}

const idle = { expectIdle: false };
const rules = (fs: Finding[]): string[] => fs.map((f) => `${f.severity}:${f.rule}`);
const has = (fs: Finding[], rule: string, p?: string): boolean =>
  fs.some((f) => f.rule === rule && (p === undefined || f.path === p));

function capture(): { out: string[]; err: string[]; stdout(t: string): void; stderr(t: string): void } {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, stdout: (t) => out.push(t), stderr: (t) => err.push(t) };
}

describe('writableBy', () => {
  it('honours the owner, group and other write bits', () => {
    assert.equal(writableBy(node(1001, 5, 0o644), QW), true);
    assert.equal(writableBy(node(1001, 5, 0o444), QW), false);
    assert.equal(writableBy(node(1000, 1001, 0o664), QW), true);
    assert.equal(writableBy(node(1000, 1001, 0o644), QW), false);
    assert.equal(writableBy(node(1000, 1000, 0o666), QW), true);
    assert.equal(writableBy(node(1000, 1000, 0o755), QW), false);
  });
});

describe('searchableBy', () => {
  it('uses only the first matching class', () => {
    assert.equal(searchableBy(node(1001, 5, 0o077, 'dir'), QW), false);
    assert.equal(searchableBy(node(1001, 5, 0o601, 'dir'), QW), false);
    assert.equal(searchableBy(node(1000, 1001, 0o701, 'dir'), QW), false);
    assert.equal(searchableBy(node(1000, 1000, 0o001, 'dir'), QW), true);
    assert.equal(searchableBy(node(1001, 5, 0o100, 'dir'), QW), true);
    assert.equal(searchableBy(node(1000, 1001, 0o010, 'dir'), QW), true);
  });
});

describe('runAudit', () => {
  it('reports nothing for a clean layout', async () => {
    assert.deepEqual(runAudit(cleanFs(), cleanProbe(), idle), []);
    const io = capture();
    assert.equal(await main([], { fs: cleanFs(), probe: cleanProbe(), ...io }), 0);
    assert.match(io.out.join(''), /0 fail, 0 warn/);
  });

  it('flags a worker-owned file in bin', () => {
    const f = cleanFs().put('/srv/quickwin/bin/quickwin-claude.sh', node(1001, 1001, 0o755));
    const r = runAudit(f, cleanProbe(), idle);
    assert.ok(has(r, 'unexpected-owner', '/srv/quickwin/bin/quickwin-claude.sh'));
    assert.ok(has(r, 'writable-by-worker', '/srv/quickwin/bin/quickwin-claude.sh'));
  });

  it('flags a file writable through the shared group', () => {
    const f = cleanFs().put('/srv/quickwin/toolchains/x', node(1000, 1001, 0o664));
    assert.ok(has(runAudit(f, cleanProbe(), idle), 'writable-by-worker', '/srv/quickwin/toolchains/x'));
  });

  it('flags a world-writable file in the owner home', () => {
    const f = cleanFs().put('/home/mike/.bashrc', node(1000, 1000, 0o666));
    assert.ok(has(runAudit(f, cleanProbe(), idle), 'writable-by-worker', '/home/mike/.bashrc'));
  });

  it('flags a writable ancestor', () => {
    const f = cleanFs().dir('/srv/quickwin', 1001, 1001, 0o755);
    assert.ok(has(runAudit(f, cleanProbe(), idle), 'writable-by-worker', '/srv/quickwin'));
  });

  it('flags a symlink out of a tree into worker space', () => {
    const f = cleanFs()
      .dir('/srv/quickwin/work', 1001, 1001, 0o2770)
      .dir('/srv/quickwin/work/t1', 1001, 1001, 0o755)
      .put('/srv/quickwin/work/t1/evil', node(1001, 1001, 0o755))
      .put('/srv/quickwin/bin/tool', node(1000, 1000, 0o777, 'symlink'));
    f.links.set('/srv/quickwin/bin/tool', '/srv/quickwin/work/t1/evil');
    assert.ok(has(runAudit(f, cleanProbe(), idle), 'symlink-escape', '/srv/quickwin/bin/tool'));
  });

  it('flags a dangling symlink in a tree', () => {
    const f = cleanFs()
      .dir('/srv/quickwin/work', 1001, 1001, 0o755)
      .put('/srv/quickwin/bin/gone', node(1000, 1000, 0o777, 'symlink'));
    f.targetText.set('/srv/quickwin/bin/gone', '../work/new/thing');
    f.realpath = (p) => (p === '/srv/quickwin/bin/gone' ? null : f.nodes.has(p) ? p : null);
    const r = runAudit(f, cleanProbe(), idle);
    const hit = r.find((x) => x.rule === 'symlink-escape' && x.path === '/srv/quickwin/bin/gone');
    assert.ok(hit);
    assert.match(hit.detail, /can create its target \/srv\/quickwin\/work\/new\/thing through \/srv\/quickwin\/work/);
  });

  it('does not fail a dangling symlink whose target the worker cannot create', () => {
    const f = cleanFs().put('/srv/quickwin/bin/gone', node(1000, 1000, 0o777, 'symlink'));
    f.targetText.set('/srv/quickwin/bin/gone', '/nowhere/x');
    f.realpath = (p) => (p === '/srv/quickwin/bin/gone' ? null : f.nodes.has(p) ? p : null);
    assert.deepEqual(runAudit(f, cleanProbe(), idle), []);
  });

  it('does not fail a dangling symlink whose nearest existing folder is unreachable', () => {
    const f = cleanFs()
      .dir('/home/mike', 1000, 1000, 0o750)
      .dir('/home/mike/snap', 1000, 1000, 0o777)
      .put('/home/mike/snap/cur', node(1000, 1000, 0o777, 'symlink'));
    f.targetText.set('/home/mike/snap/cur', '12/gone');
    f.realpath = (p) => (p === '/home/mike/snap/cur' ? null : f.nodes.has(p) ? p : null);
    const r = runAudit(f, cleanProbe(), idle);
    assert.ok(!r.some((x) => x.severity === 'fail'));
    assert.ok(has(r, 'unreachable-writable', '/home/mike'));
  });

  it('fails a dangling symlink when the worker can write a grandparent of the nearest folder', () => {
    const f = cleanFs()
      .dir('/srv/x', 1001, 1001, 0o755)
      .dir('/srv/x/locked', 1000, 1000, 0o755)
      .put('/srv/quickwin/bin/tool', node(1000, 1000, 0o777, 'symlink'));
    f.targetText.set('/srv/quickwin/bin/tool', '/srv/x/locked/sub/tool');
    f.realpath = (p) => (p === '/srv/quickwin/bin/tool' ? null : f.nodes.has(p) ? p : null);
    const r = runAudit(f, cleanProbe(), idle);
    const hit = r.find((x) => x.rule === 'symlink-escape');
    assert.ok(hit);
    assert.match(hit.detail, /through \/srv\/x\b/);
  });

  it('fails dangling links through a link followed before dot-dot', () => {
    const f = cleanFs()
      .dir('/opt', 0, 0, 0o755)
      .dir('/opt/vendor', 0, 0, 0o755)
      .dir('/srv/shared', 1001, 1001, 0o755)
      .dir('/srv/shared/v1', 1001, 1001, 0o755)
      .put('/opt/vendor/current', node(0, 0, 0o777, 'symlink'))
      .put('/usr/local/bin/tool', node(0, 0, 0o777, 'symlink'));
    f.targetText.set('/opt/vendor/current', '/srv/shared/v1');
    f.targetText.set('/usr/local/bin/tool', '/opt/vendor/current/../bin/tool');
    f.realpath = (p) => (p === '/usr/local/bin/tool' ? null : f.nodes.has(p) ? p : null);
    const r = runAudit(f, cleanProbe(), idle);
    const hit = r.find((x) => x.rule === 'writable-by-worker' && x.path === '/srv/shared');
    const link = r.find((x) => x.rule === 'symlink-escape' && x.path === '/usr/local/bin/tool');
    assert.ok(hit || link);
    assert.ok(link);
    assert.match(link.detail, /\/srv\/shared\/bin\/tool/);
  });

  it('fails a dangling link whose text cannot be read', () => {
    const f = cleanFs().put('/srv/quickwin/bin/tool', node(1000, 1000, 0o777, 'symlink'));
    f.realpath = (p) => (p === '/srv/quickwin/bin/tool' ? null : f.nodes.has(p) ? p : null);
    assert.ok(has(runAudit(f, cleanProbe(), idle), 'symlink-escape', '/srv/quickwin/bin/tool'));
  });

  it('keeps a snap-style dangling link quiet when its folder is unreachable', () => {
    const f = cleanFs()
      .dir('/home/mike', 1000, 1000, 0o750)
      .dir('/home/mike/snap', 1000, 1000, 0o700)
      .dir('/home/mike/snap/firefox', 1000, 1000, 0o700)
      .put('/home/mike/snap/firefox/current', node(1000, 1000, 0o777, 'symlink'));
    f.targetText.set('/home/mike/snap/firefox/current', '7777');
    f.realpath = (p) => (p === '/home/mike/snap/firefox/current' ? null : f.nodes.has(p) ? p : null);
    assert.deepEqual(runAudit(f, cleanProbe(), idle), []);
  });

  it('treats an ancestor the kernel lets the worker search as reachable', () => {
    const f = cleanFs()
      .dir('/srv/data', 1000, 1000, 0o750)
      .put('/srv/data/f', node(1000, 1000, 0o666))
      .put('/home/mike/link', node(1000, 1000, 0o777, 'symlink'));
    f.links.set('/home/mike/link', '/srv/data/f');
    const asked: string[] = [];
    const probe = cleanProbe({
      canSearch: (_u, d) => {
        asked.push(d);
        return d === '/srv/data';
      },
    });
    const r = runAudit(f, probe, idle);
    assert.ok(has(r, 'writable-by-worker', '/srv/data/f'));
    assert.deepEqual(asked, ['/srv/data']);
  });

  it('warns, not fails, for a world-writable file under a home the worker cannot enter', () => {
    const f = cleanFs()
      .dir('/home/mike', 1000, 1000, 0o750)
      .put('/home/mike/.bashrc', node(1000, 1000, 0o666));
    const r = runAudit(f, cleanProbe(), idle);
    assert.deepEqual(rules(r), ['warn:unreachable-writable']);
    assert.equal(r[0]?.path, '/home/mike');
    assert.match(r[0]?.detail ?? '', /world-writable, but quickwin cannot reach it \(\/home\/mike blocks it\)/);
  });

  it('fails the same file when the home is world-searchable', () => {
    const f = cleanFs().put('/home/mike/.bashrc', node(1000, 1000, 0o666));
    assert.ok(has(runAudit(f, cleanProbe(), idle), 'writable-by-worker', '/home/mike/.bashrc'));
  });

  it('fails when an ancestor is traversable through a group the worker is in', () => {
    const f = cleanFs()
      .dir('/home/mike', 1000, 1001, 0o750)
      .put('/home/mike/.bashrc', node(1000, 1000, 0o666));
    assert.ok(has(runAudit(f, cleanProbe(), idle), 'writable-by-worker', '/home/mike/.bashrc'));
  });

  it('treats an ancestor with an ACL as reachable', () => {
    const f = cleanFs()
      .dir('/home/mike', 1000, 1000, 0o750)
      .put('/home/mike/.bashrc', node(1000, 1000, 0o666));
    const probe = cleanProbe({ aclPaths: (r) => (r === '/home/mike' ? ['/home/mike'] : []) });
    const r = runAudit(f, probe, idle);
    assert.ok(has(r, 'writable-by-worker', '/home/mike/.bashrc'));
    assert.ok(has(r, 'acl-present', '/home/mike'));
  });

  it('collapses unreachable items into one warning per blocking folder', () => {
    const f = cleanFs().dir('/home/mike', 1000, 1000, 0o750);
    for (let i = 0; i < 50; i++) f.put(`/home/mike/f${i}`, node(1000, 1000, 0o777));
    f.dir('/home/mike/sub', 1000, 1000, 0o777).put('/home/mike/sub/x', node(1000, 1000, 0o777));
    const r = runAudit(f, cleanProbe(), idle);
    assert.equal(r.length, 1);
    assert.equal(r[0]?.severity, 'warn');
    assert.match(r[0]?.detail ?? '', /52 items, e\.g\. \/home\/mike\/f0/);
  });

  it('names the topmost blocking folder', () => {
    const f = cleanFs()
      .dir('/home/mike', 1000, 1000, 0o750)
      .dir('/home/mike/a', 1000, 1000, 0o700)
      .put('/home/mike/a/x', node(1000, 1000, 0o777));
    const r = runAudit(f, cleanProbe(), idle);
    assert.deepEqual(
      r.map((x) => x.path),
      ['/home/mike'],
    );
  });

  it('flags a PATH symlink whose target the worker can write, naming the target', () => {
    const f = cleanFs()
      .put('/tmp-target', node(1001, 1001, 0o644))
      .put('/usr/local/bin/x', node(0, 0, 0o777, 'symlink'));
    f.links.set('/usr/local/bin/x', '/tmp-target');
    const r = runAudit(f, cleanProbe(), idle);
    assert.ok(has(r, 'writable-by-worker', '/tmp-target'));
  });

  it('flags a writable PATH folder entry', () => {
    const f = cleanFs().put('/usr/local/bin/hasura', node(1001, 1001, 0o755));
    assert.ok(has(runAudit(f, cleanProbe(), idle), 'writable-by-worker', '/usr/local/bin/hasura'));
  });

  it('flags a writable git config file', () => {
    const f = cleanFs().put('/home/mike/.gitconfig', node(1000, 1001, 0o664));
    assert.ok(has(runAudit(f, cleanProbe(), idle), 'writable-by-worker', '/home/mike/.gitconfig'));
  });

  it('flags paths with an extended ACL', () => {
    const probe = cleanProbe({ aclPaths: (r) => (r === '/srv/quickwin/etc' ? ['/srv/quickwin/etc/gitconfig'] : []) });
    assert.ok(has(runAudit(cleanFs(), probe, idle), 'acl-present', '/srv/quickwin/etc/gitconfig'));
  });

  it('trusts what quickwin can really write over the mode bits', () => {
    const probe = cleanProbe({ canWrite: (_u, p) => p === '/srv/quickwin/etc' });
    const r = runAudit(cleanFs(), probe, idle);
    const hit = r.find((x) => x.rule === 'writable-by-worker' && x.path === '/srv/quickwin/etc');
    assert.ok(hit);
    assert.match(hit.detail, /checked as quickwin/);
  });

  it('flags privileged and shared groups', () => {
    const r = runAudit(
      cleanFs(),
      cleanProbe({ principal: (u) => (u === 'mike' ? MIKE : { ...QW, gids: [1001, 998, 1000] }) }),
      idle,
    );
    assert.ok(has(r, 'privileged-group'));
    assert.ok(has(r, 'shared-group'));
  });

  it('flags sudo rights, linger and cron', () => {
    const r = runAudit(
      cleanFs(),
      cleanProbe({
        sudoRights: () => 'User quickwin may run the following commands: (ALL) ALL',
        lingerOn: () => true,
        cronDenied: () => false,
      }),
      idle,
    );
    assert.deepEqual(rules(r).sort(), ['fail:worker-cron', 'fail:worker-linger', 'fail:worker-sudo']);
  });

  it('flags a crontab', () => {
    assert.ok(has(runAudit(cleanFs(), cleanProbe({ hasCrontab: () => true }), idle), 'worker-cron'));
  });

  it('builds the crontab spool path from a valid user name', () => {
    assert.equal(crontabSpoolPath('quickwin'), '/var/spool/cron/crontabs/quickwin');
  });

  it('refuses a user name that could escape the spool directory', () => {
    for (const bad of ['', '../root', 'a/b', 'quick win', 'Quick', '-x']) {
      assert.throws(() => crontabSpoolPath(bad), /not a usable user name/);
    }
  });

  it('flags a token file with a loose mode or a missing file', () => {
    const probe = cleanProbe({
      secretFile: (p) => (p === '/home/quickwin/.gitlab-read-token' ? { owner: 'quickwin', mode: 0o644 } : null),
    });
    const r = runAudit(cleanFs(), probe, idle);
    assert.ok(has(r, 'secret-file', '/home/quickwin/.gitlab-read-token'));
    assert.ok(has(r, 'secret-file', '/home/quickwin/.claude-oauth-token'));
  });

  it('warns about a container process by command name and never counts it as a worker process', () => {
    const probe = cleanProbe({ processes: () => ({ host: [], container: [{ pid: 900, command: 'postgres' }] }) });
    const findings = runAudit(cleanFs(), probe, { expectIdle: true });
    assert.ok(!has(findings, 'worker-processes'));
    const w = findings.find((f) => f.rule === 'container-process');
    assert.equal(w?.severity, 'warn');
    assert.match(w?.detail ?? '', /pid 900 \(postgres\)/);
  });

  it('flags running processes only when idle is expected', () => {
    const probe = cleanProbe({ processes: () => ({ host: [4242], container: [] }) });
    assert.ok(has(runAudit(cleanFs(), probe, { expectIdle: true }), 'worker-processes'));
    assert.ok(!has(runAudit(cleanFs(), probe, idle), 'worker-processes'));
  });

  it('warns about proof-of-concept leftovers without failing', async () => {
    const f = cleanFs()
      .dir('/srv/quickwin/mirrors', 1001, 1001)
      .put('/srv/quickwin/bin/setup-quickwin-maps.sh', node(1000, 1000, 0o755));
    const probe = cleanProbe({
      secretFile: (p) =>
        p === '/home/quickwin/.local/bin/claude' || p.endsWith('-token') ? { owner: 'quickwin', mode: 0o600 } : null,
    });
    const r = runAudit(f, probe, idle);
    assert.deepEqual(rules(r), ['warn:poc-leftover', 'warn:poc-leftover', 'warn:poc-leftover']);
    const paths = r.map((x) => x.path);
    assert.ok(paths.includes('/srv/quickwin/mirrors'));
    assert.ok(paths.includes('/srv/quickwin/bin/setup-quickwin-maps.sh'));
    assert.ok(paths.includes('/home/quickwin/.local/bin/claude'));
    assert.equal(await main([], { fs: f, probe, ...capture() }), 0);
  });

  it('does not enter a folder on another device', () => {
    const f = cleanFs()
      .dir('/home/mike/mnt', 1000, 1000, 0o755, 2)
      .put('/home/mike/mnt/evil', node(1001, 1001, 0o666));
    const r = runAudit(f, cleanProbe(), idle);
    assert.deepEqual(rules(r), ['warn:not-scanned']);
  });

  it('reports a missing owned tree', () => {
    const f = cleanFs();
    f.nodes.delete('/srv/quickwin/runs');
    assert.ok(has(runAudit(f, cleanProbe(), idle), 'missing', '/srv/quickwin/runs'));
  });

  it('formats one line per finding and a count line', () => {
    const text = formatReport([
      { severity: 'fail', rule: 'writable-by-worker', path: '/srv/quickwin/bin/x', detail: 'd' },
      { severity: 'warn', rule: 'worker-processes', detail: 'e' },
    ]);
    assert.equal(text, 'FAIL writable-by-worker /srv/quickwin/bin/x: d\nWARN worker-processes: e\n1 fail, 1 warn\n');
  });
});

describe('ownership audit main', () => {
  it('returns 2 with the reason on stderr when a probe fails', async () => {
    const io = capture();
    const probe = cleanProbe({
      aclPaths: () => {
        throw new Error('getfacl not found');
      },
    });
    assert.equal(await main([], { fs: cleanFs(), probe, ...io }), 2);
    assert.deepEqual(io.out, []);
    assert.match(io.err.join(''), /getfacl not found/);
  });

  it('refuses an unknown argument', async () => {
    const io = capture();
    assert.equal(await main(['--fix'], { fs: cleanFs(), probe: cleanProbe(), ...io }), 2);
    assert.deepEqual(io.out, []);
  });

  it('writes one JSON object with --json, flags in either order', async () => {
    const probe = cleanProbe({ processes: () => ({ host: [4242], container: [] }) });
    for (const argv of [
      ['--expect-idle', '--json'],
      ['--json', '--expect-idle'],
    ]) {
      const io = capture();
      assert.equal(await main(argv, { fs: cleanFs(), probe, ...io }), 1);
      assert.equal(io.out.length, 1);
      const body = JSON.parse(io.out[0] ?? '') as { findings: Finding[]; counts: { fail: number; warn: number } };
      assert.equal(body.counts.fail, 1);
      assert.equal(body.counts.warn, 0);
      assert.equal(body.findings[0]?.rule, 'worker-processes');
    }
  });

  it('leaves stdout empty on a probe error with --json', async () => {
    const io = capture();
    const probe = cleanProbe({
      sudoRights: () => {
        throw new Error('sudo needs a password');
      },
    });
    assert.equal(await main(['--json'], { fs: cleanFs(), probe, ...io }), 2);
    assert.deepEqual(io.out, []);
    assert.match(io.err.join(''), /sudo needs a password/);
  });

  it('imports only node built-ins, the layout module and the process table reader', () => {
    const file = path.resolve(import.meta.dirname, '../src/bartleby/ownership-audit.js');
    const text = fs.readFileSync(file, 'utf8');
    const specs = [...text.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1] ?? '');
    assert.ok(specs.length > 0);
    for (const s of specs) assert.ok(s.startsWith('node:') || s === './layout.js' || s === './proc-table.js', s);
  });
});

describe('ownership audit extra cases', () => {
  it('ignores a symlink own mode when its target is clean', () => {
    const f = cleanFs()
      .put('/srv/quickwin/bin/link', node(1000, 1000, 0o777, 'symlink'))
      .put('/srv/quickwin/etc/target', node(1000, 1000, 0o644));
    f.links.set('/srv/quickwin/bin/link', '/srv/quickwin/etc/target');
    assert.deepEqual(runAudit(f, cleanProbe(), idle), []);
  });

  it('flags a worker-writable ancestor of a git config file', () => {
    const f = cleanFs().dir('/home/mike', 1001, 1001, 0o755);
    assert.ok(has(runAudit(f, cleanProbe(), idle), 'writable-by-worker', '/home/mike'));
  });

  it('flags a worker-writable ancestor of a PATH folder', () => {
    const f = cleanFs().dir('/usr/local', 0, 1001, 0o775);
    assert.ok(has(runAudit(f, cleanProbe(), idle), 'writable-by-worker', '/usr/local'));
  });

  it('flags a worker-owned script on the owner PATH', () => {
    const f = cleanFs().put('/usr/local/bin/deploy', node(1001, 1001, 0o755));
    const r = runAudit(f, cleanProbe(), idle);
    assert.ok(has(r, 'writable-by-worker', '/usr/local/bin/deploy'));
  });

  it('flags an ACL anywhere under the owner home', () => {
    const probe = cleanProbe({ aclPaths: (r) => (r === '/home/mike' ? ['/home/mike/.bashrc'] : []) });
    assert.ok(has(runAudit(cleanFs(), probe, idle), 'acl-present', '/home/mike/.bashrc'));
  });

  it('flags a writable git config when quickwin can really write it', () => {
    const probe = cleanProbe({ canWrite: (_u, p) => p === '/home/mike/.gitconfig' });
    assert.ok(has(runAudit(cleanFs(), probe, idle), 'writable-by-worker', '/home/mike/.gitconfig'));
  });

  it('returns 1 and prints the finding line for a failing plain report', async () => {
    const io = capture();
    const f = cleanFs().put('/srv/quickwin/bin/x', node(1001, 1001, 0o755));
    assert.equal(await main([], { fs: f, probe: cleanProbe(), ...io }), 1);
    assert.match(io.out.join(''), /^FAIL /m);
    assert.deepEqual(io.err, []);
  });

  it('returns 1 for a running worker process under --expect-idle', async () => {
    const io = capture();
    assert.equal(
      await main(['--expect-idle'], {
        fs: cleanFs(),
        probe: cleanProbe({ processes: () => ({ host: [7], container: [] }) }),
        ...io,
      }),
      1,
    );
    assert.match(io.out.join(''), /worker-processes/);
  });

  it('keeps JSON clean for a poc-leftover warn and exits 0', async () => {
    const io = capture();
    const f = cleanFs().dir('/srv/quickwin/maps', 1001, 1001);
    assert.equal(await main(['--json'], { fs: f, probe: cleanProbe(), ...io }), 0);
    const body = JSON.parse(io.out[0] ?? '') as { findings: Finding[]; counts: { fail: number; warn: number } };
    assert.deepEqual(body.counts, { fail: 0, warn: 1 });
    assert.equal(body.findings[0]?.rule, 'poc-leftover');
  });

  it('refuses an unknown flag next to a valid one with empty stdout', async () => {
    const io = capture();
    assert.equal(await main(['--json', '--fix'], { fs: cleanFs(), probe: cleanProbe(), ...io }), 2);
    assert.deepEqual(io.out, []);
    assert.ok(io.err.join('').length > 0);
  });
});
