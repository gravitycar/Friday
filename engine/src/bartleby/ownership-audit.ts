import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BARTLEBY_LAYOUT,
  BARTLEBY_USERS,
  OWNED_TREES,
  POC_BIN_FILES,
  POC_LEFTOVERS,
  WORKER_CLAUDE_TOKEN_FILE,
  WORKER_POC_LEFTOVERS,
  WORKER_READ_TOKEN_FILE,
} from './layout.js';
import { readProcTable } from './proc-table.js';

export interface Principal {
  name: string;
  uid: number;
  gids: readonly number[];
}
export interface FsNode {
  uid: number;
  gid: number;
  mode: number;
  dev: number;
  kind: 'dir' | 'file' | 'symlink' | 'other';
}
export interface AuditFs {
  lstat(p: string): FsNode | null;
  readdir(p: string): string[];
  realpath(p: string): string | null;
  readlink(p: string): string | null;
}
export interface WorkerProcesses {
  host: number[];
  container: { pid: number; command: string }[];
}
export interface AuditProbe {
  principal(user: string): Principal;
  groupName(gid: number): string;
  aclPaths(root: string): string[];
  canWrite(user: string, p: string): boolean;
  canSearch(user: string, dir: string): boolean;
  sudoRights(user: string): string;
  lingerOn(user: string): boolean;
  cronDenied(user: string): boolean;
  hasCrontab(user: string): boolean;
  secretFile(p: string): { owner: string; mode: number } | null;
  processes(user: string): WorkerProcesses;
  gitConfigFiles(): string[];
  ownerPath(): string[];
}
export type AuditRule =
  | 'missing'
  | 'writable-by-worker'
  | 'unexpected-owner'
  | 'acl-present'
  | 'unreachable-writable'
  | 'symlink-escape'
  | 'privileged-group'
  | 'shared-group'
  | 'worker-sudo'
  | 'worker-linger'
  | 'worker-cron'
  | 'secret-file'
  | 'worker-processes'
  | 'container-process'
  | 'not-scanned'
  | 'poc-leftover';
export interface Finding {
  severity: 'fail' | 'warn';
  rule: AuditRule;
  path?: string;
  detail: string;
}
export interface AuditOptions {
  expectIdle: boolean;
}
export interface AuditJson {
  findings: Finding[];
  counts: { fail: number; warn: number };
}
export interface AuditDeps {
  fs: AuditFs;
  probe: AuditProbe;
  stdout(text: string): void;
  stderr(text: string): void;
}

export const PRIVILEGED_GROUPS = [
  'sudo',
  'admin',
  'wheel',
  'adm',
  'docker',
  'lxd',
  'libvirt',
  'disk',
  'shadow',
] as const;

const S_IWUSR = 0o200;
const S_IWGRP = 0o020;
const S_IWOTH = 0o002;
const S_IXUSR = 0o100;
const S_IXGRP = 0o010;
const S_IXOTH = 0o001;
const MAX_LINK_HOPS = 8;

export function writableBy(n: FsNode, p: Principal): boolean {
  if (n.uid === p.uid && (n.mode & S_IWUSR) !== 0) return true;
  if (p.gids.includes(n.gid) && (n.mode & S_IWGRP) !== 0) return true;
  return (n.mode & S_IWOTH) !== 0;
}

export function searchableBy(n: FsNode, p: Principal): boolean {
  if (p.uid === 0) return true;
  if (n.uid === p.uid) return (n.mode & S_IXUSR) !== 0;
  if (p.gids.includes(n.gid)) return (n.mode & S_IXGRP) !== 0;
  return (n.mode & S_IXOTH) !== 0;
}

interface Unreachable {
  count: number;
  sample: string;
  world: boolean;
}

function ancestorsOf(p: string): string[] {
  const out: string[] = [];
  let cur = path.posix.dirname(p);
  for (;;) {
    out.push(cur);
    const next = path.posix.dirname(cur);
    if (next === cur) return out;
    cur = next;
  }
}

class Collector {
  readonly findings: Finding[] = [];
  private readonly keys = new Set<string>();

  add(f: Finding): void {
    const key = `${f.rule}\0${f.path ?? ''}\0${f.detail}`;
    if (this.keys.has(key)) return;
    this.keys.add(key);
    this.findings.push(f);
  }

  has(rule: AuditRule, p: string): boolean {
    return this.findings.some((f) => f.rule === rule && f.path === p);
  }
}

class Audit {
  private readonly out = new Collector();
  private readonly worker: Principal;
  private readonly owner: Principal;
  private readonly targets = new Set<string>();
  private readonly aclPaths = new Set<string>();
  private readonly blockers = new Map<string, string | null>();
  private readonly unreachable = new Map<string, Unreachable>();
  private readonly unreachableSeen = new Set<string>();

  constructor(
    private readonly fs: AuditFs,
    private readonly probe: AuditProbe,
    private readonly opts: AuditOptions,
  ) {
    this.worker = probe.principal(BARTLEBY_USERS.worker);
    this.owner = probe.principal(BARTLEBY_USERS.owner);
  }

  run(): Finding[] {
    const ownedRoots = OWNED_TREES.map((k) => BARTLEBY_LAYOUT[k] as string);
    const homeRoot = BARTLEBY_LAYOUT.ownerHome as string;
    this.loadAcls([...ownedRoots, homeRoot]);

    for (const root of ownedRoots) {
      const node = this.fs.lstat(root);
      if (!node) this.out.add({ severity: 'fail', rule: 'missing', path: root, detail: 'folder does not exist' });
      else this.walk(root, node, node.dev, true);
      this.targets.add(root);
    }

    const homeNode = this.fs.lstat(homeRoot);
    if (!homeNode) this.out.add({ severity: 'fail', rule: 'missing', path: homeRoot, detail: 'folder does not exist' });
    else this.walk(homeRoot, homeNode, homeNode.dev, false);
    this.targets.add(homeRoot);

    this.checkPath();
    this.checkGitConfig();
    this.checkAncestors();
    this.checkAcls();
    this.checkGroundTruth();
    this.checkAccounts();
    this.checkSecrets();
    this.checkIdle();
    this.checkPocLeftovers();
    this.reportUnreachable();
    return this.out.findings;
  }

  private loadAcls(roots: string[]): void {
    for (const root of roots) {
      if (!this.fs.lstat(root)) continue;
      for (const p of this.probe.aclPaths(root)) this.aclPaths.add(p);
    }
  }

  private traversable(dir: string): boolean {
    const node = this.fs.lstat(dir);
    if (!node || node.kind !== 'dir') return true;
    if (this.aclPaths.has(dir)) return true;
    if (searchableBy(node, this.worker)) return true;
    return this.probe.canSearch(this.worker.name, dir);
  }

  private blockerOf(p: string): string | null {
    const dir = path.posix.dirname(p);
    if (dir === p) return null;
    const cached = this.blockers.get(dir);
    if (cached !== undefined) return cached;
    const above = this.blockerOf(dir);
    const result = above !== null ? above : this.traversable(dir) ? null : dir;
    this.blockers.set(dir, result);
    return result;
  }

  private reachableWritable(p: string, node: FsNode): boolean {
    if (!writableBy(node, this.worker)) return false;
    const blocker = this.blockerOf(p);
    if (blocker === null) return true;
    if (!this.unreachableSeen.has(p)) {
      this.unreachableSeen.add(p);
      const world = (node.mode & S_IWOTH) !== 0;
      const prev = this.unreachable.get(blocker);
      if (prev) {
        prev.count += 1;
        prev.world = prev.world && world;
      } else {
        this.unreachable.set(blocker, { count: 1, sample: p, world });
      }
    }
    return false;
  }

  private reportUnreachable(): void {
    for (const [blocker, u] of [...this.unreachable].sort(([a], [b]) => a.localeCompare(b))) {
      const what = u.world ? 'world-writable' : 'writable';
      const items = u.count === 1 ? u.sample : `${u.count} items, e.g. ${u.sample}`;
      this.out.add({
        severity: 'warn',
        rule: 'unreachable-writable',
        path: blocker,
        detail: `${what}, but ${this.worker.name} cannot reach it (${blocker} blocks it): ${items}`,
      });
    }
  }

  private checkWritable(p: string, node: FsNode): boolean {
    if (node.kind === 'symlink') return false;
    if (!this.reachableWritable(p, node)) return false;
    this.out.add({
      severity: 'fail',
      rule: 'writable-by-worker',
      path: p,
      detail: `${this.worker.name} can write it (owner uid ${node.uid}, gid ${node.gid}, mode ${(node.mode & 0o7777).toString(8)})`,
    });
    return true;
  }

  private walk(p: string, node: FsNode, rootDev: number, owned: boolean): void {
    this.checkWritable(p, node);
    if (owned && node.uid !== this.owner.uid && node.uid !== 0) {
      this.out.add({
        severity: 'fail',
        rule: 'unexpected-owner',
        path: p,
        detail: `owned by uid ${node.uid}, expected ${this.owner.name} or root`,
      });
    }
    if (node.kind === 'symlink') {
      this.checkSymlink(p, owned ? 'symlink-escape' : 'writable-by-worker');
      return;
    }
    if (node.kind !== 'dir') return;
    if (node.dev !== rootDev) {
      this.out.add({
        severity: 'warn',
        rule: 'not-scanned',
        path: p,
        detail: 'on another device, not entered',
      });
      return;
    }
    let names: string[];
    try {
      names = this.fs.readdir(p);
    } catch (err) {
      this.out.add({
        severity: 'warn',
        rule: 'not-scanned',
        path: p,
        detail: `cannot read the folder: ${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }
    for (const name of [...names].sort()) {
      const child = path.posix.join(p, name);
      const childNode = this.fs.lstat(child);
      if (childNode) this.walk(child, childNode, rootDev, owned);
    }
  }

  private checkSymlink(link: string, rule: 'symlink-escape' | 'writable-by-worker'): void {
    const target = this.fs.realpath(link);
    if (target === null) {
      this.checkDangling(link);
      return;
    }
    for (const q of [target, ...ancestorsOf(target)]) {
      const node = this.fs.lstat(q);
      if (!node || !this.reachableWritable(q, node)) continue;
      if (rule === 'symlink-escape') {
        this.out.add({
          severity: 'fail',
          rule,
          path: link,
          detail: `points to ${target}, which ${this.worker.name} can change through ${q}`,
        });
      } else {
        this.out.add({
          severity: 'fail',
          rule,
          path: q,
          detail: `${this.worker.name} can write it; ${link} points to ${target}`,
        });
      }
      return;
    }
  }

  private firstMissingFolder(link: string): { folder: string; target: string } | null {
    const first = this.fs.readlink(link);
    if (first === null) return null;
    const home = path.posix.dirname(link);
    let cur = this.fs.realpath(home) ?? home;
    let hops = 1;
    let parts = first.split('/');
    if (first.startsWith('/')) cur = '/';
    while (parts.length > 0) {
      const c = parts.shift() as string;
      if (c === '' || c === '.') continue;
      if (c === '..') {
        cur = path.posix.dirname(cur);
        continue;
      }
      const next = path.posix.join(cur, c);
      const node = this.fs.lstat(next);
      if (node === null) return { folder: cur, target: path.posix.join(next, ...parts) };
      if (node.kind === 'symlink') {
        hops += 1;
        if (hops > MAX_LINK_HOPS) return null;
        const t = this.fs.readlink(next);
        if (t === null) return null;
        if (t.startsWith('/')) cur = '/';
        parts = [...t.split('/'), ...parts];
        continue;
      }
      if (node.kind !== 'dir') return { folder: cur, target: path.posix.join(next, ...parts) };
      cur = next;
    }
    return null;
  }

  private checkDangling(link: string): void {
    const found = this.firstMissingFolder(link);
    if (found === null) {
      this.out.add({
        severity: 'fail',
        rule: 'symlink-escape',
        path: link,
        detail: 'symlink cannot be resolved and its target cannot be worked out',
      });
      return;
    }
    for (const q of [found.folder, ...ancestorsOf(found.folder)]) {
      const node = this.fs.lstat(q);
      if (!node || !this.reachableWritable(q, node)) continue;
      this.out.add({
        severity: 'fail',
        rule: 'symlink-escape',
        path: link,
        detail: `symlink cannot be resolved, and ${this.worker.name} can create its target ${found.target} through ${q}`,
      });
      return;
    }
  }

  private checkPath(): void {
    for (const dir of this.probe.ownerPath()) {
      if (dir === '') continue;
      const node = this.fs.lstat(dir);
      this.targets.add(dir);
      if (!node) continue;
      this.checkWritable(dir, node);
      if (node.kind === 'symlink') {
        this.checkSymlink(dir, 'writable-by-worker');
        continue;
      }
      if (node.kind !== 'dir') continue;
      let names: string[];
      try {
        names = this.fs.readdir(dir);
      } catch (err) {
        this.out.add({
          severity: 'warn',
          rule: 'not-scanned',
          path: dir,
          detail: `cannot read the folder: ${err instanceof Error ? err.message : String(err)}`,
        });
        continue;
      }
      for (const name of [...names].sort()) {
        const entry = path.posix.join(dir, name);
        const entryNode = this.fs.lstat(entry);
        if (!entryNode) continue;
        this.checkWritable(entry, entryNode);
        if (entryNode.kind === 'symlink') this.checkSymlink(entry, 'writable-by-worker');
      }
    }
  }

  private checkGitConfig(): void {
    for (const file of this.probe.gitConfigFiles()) {
      this.targets.add(file);
      const node = this.fs.lstat(file);
      if (!node) continue;
      this.checkWritable(file, node);
      if (node.kind === 'symlink') this.checkSymlink(file, 'writable-by-worker');
    }
  }

  private checkAncestors(): void {
    for (const t of [...this.targets]) {
      for (const a of ancestorsOf(t)) {
        const node = this.fs.lstat(a);
        if (node) this.checkWritable(a, node);
      }
    }
  }

  private checkAcls(): void {
    for (const p of [...this.aclPaths].sort()) {
      this.out.add({
        severity: 'fail',
        rule: 'acl-present',
        path: p,
        detail: 'has an extended ACL, which can grant access the mode bits do not show',
      });
    }
  }

  private checkGroundTruth(): void {
    const all = new Set<string>();
    for (const t of this.targets) {
      all.add(t);
      for (const a of ancestorsOf(t)) all.add(a);
    }
    for (const p of [...all].sort()) {
      if (!this.fs.lstat(p) || this.out.has('writable-by-worker', p)) continue;
      if (this.probe.canWrite(this.worker.name, p)) {
        this.out.add({
          severity: 'fail',
          rule: 'writable-by-worker',
          path: p,
          detail: `${this.worker.name} can write it (checked as ${this.worker.name})`,
        });
      }
    }
  }

  private checkAccounts(): void {
    const w = this.worker;
    const names = new Map<number, string>();
    for (const gid of [...w.gids, ...this.owner.gids]) {
      if (!names.has(gid)) names.set(gid, this.probe.groupName(gid));
    }
    for (const gid of w.gids) {
      const name = names.get(gid) ?? String(gid);
      if ((PRIVILEGED_GROUPS as readonly string[]).includes(name)) {
        this.out.add({
          severity: 'fail',
          rule: 'privileged-group',
          detail: `${w.name} is in the privileged group ${name}`,
        });
      }
    }
    for (const gid of w.gids) {
      const name = names.get(gid) ?? String(gid);
      if (name !== w.name && this.owner.gids.includes(gid)) {
        this.out.add({
          severity: 'fail',
          rule: 'shared-group',
          detail: `${w.name} shares the group ${name} with ${this.owner.name}`,
        });
      }
    }
    if (!/is not allowed to run sudo/.test(this.probe.sudoRights(w.name))) {
      this.out.add({ severity: 'fail', rule: 'worker-sudo', detail: `${w.name} has sudo rights` });
    }
    if (this.probe.lingerOn(w.name)) {
      this.out.add({ severity: 'fail', rule: 'worker-linger', detail: `systemd linger is on for ${w.name}` });
    }
    if (!this.probe.cronDenied(w.name)) {
      this.out.add({ severity: 'fail', rule: 'worker-cron', detail: `${w.name} is not listed in /etc/cron.deny` });
    }
    if (this.probe.hasCrontab(w.name)) {
      this.out.add({ severity: 'fail', rule: 'worker-cron', detail: `${w.name} has a crontab` });
    }
  }

  private checkSecrets(): void {
    for (const file of [WORKER_READ_TOKEN_FILE, WORKER_CLAUDE_TOKEN_FILE]) {
      const s = this.probe.secretFile(file);
      if (!s) {
        this.out.add({ severity: 'fail', rule: 'secret-file', path: file, detail: 'token file is missing' });
      } else if (s.owner !== this.worker.name || s.mode !== 0o600) {
        this.out.add({
          severity: 'fail',
          rule: 'secret-file',
          path: file,
          detail: `owned by ${s.owner} with mode ${s.mode.toString(8)}, expected ${this.worker.name} and 600`,
        });
      }
    }
  }

  private checkIdle(): void {
    if (!this.opts.expectIdle) return;
    const { host: pids, container } = this.probe.processes(this.worker.name);
    for (const c of container) {
      this.out.add({
        severity: 'warn',
        rule: 'container-process',
        detail: `pid ${c.pid} (${c.command}) runs as ${this.worker.name}'s uid in another PID namespace (a container); not counted`,
      });
    }
    if (pids.length > 0) {
      this.out.add({
        severity: 'fail',
        rule: 'worker-processes',
        detail: `${this.worker.name} has ${pids.length} running process(es): ${pids.join(', ')}`,
      });
    }
  }

  private checkPocLeftovers(): void {
    const note = 'left from the proof of concept; retiring it removes it, and v1 never runs anything there';
    const owned = [...POC_LEFTOVERS, ...POC_BIN_FILES.map((f) => path.posix.join(BARTLEBY_LAYOUT.bin, f))];
    for (const p of owned) {
      if (this.fs.lstat(p)) this.out.add({ severity: 'warn', rule: 'poc-leftover', path: p, detail: note });
    }
    for (const p of WORKER_POC_LEFTOVERS) {
      if (this.probe.secretFile(p)) this.out.add({ severity: 'warn', rule: 'poc-leftover', path: p, detail: note });
    }
  }
}

export function runAudit(fsApi: AuditFs, probe: AuditProbe, opts: AuditOptions): Finding[] {
  return new Audit(fsApi, probe, opts).run();
}

function countsOf(findings: readonly Finding[]): AuditJson['counts'] {
  return {
    fail: findings.filter((f) => f.severity === 'fail').length,
    warn: findings.filter((f) => f.severity === 'warn').length,
  };
}

export function formatReport(findings: readonly Finding[]): string {
  const lines = findings.map((f) => `${f.severity.toUpperCase()} ${f.rule}${f.path ? ` ${f.path}` : ''}: ${f.detail}`);
  const c = countsOf(findings);
  lines.push(`${c.fail} fail, ${c.warn} warn`);
  return lines.join('\n') + '\n';
}

interface Spawned {
  status: number;
  stdout: string;
  stderr: string;
}

function spawn(cmd: string, args: readonly string[], cwd?: string): Spawned {
  const r = spawnSync(cmd, [...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 120_000,
    maxBuffer: 256 * 1024 * 1024,
    cwd,
  });
  if (r.error) throw new Error(`${cmd} failed to run: ${r.error.message}`);
  if (r.status === null) throw new Error(`${cmd} ended by signal ${String(r.signal)}`);
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

function intOf(text: string, what: string): number {
  const n = Number(text.trim());
  if (!Number.isInteger(n)) throw new Error(`unexpected ${what}: ${text.trim()}`);
  return n;
}

export function crontabSpoolPath(user: string): string {
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(user)) throw new Error(`not a usable user name for a crontab path: ${user}`);
  return `/var/spool/cron/crontabs/${user}`;
}

export function realProbe(): AuditProbe {
  return {
    principal(user) {
      const uid = spawn('id', ['-u', user]);
      const gids = spawn('id', ['-G', user]);
      if (uid.status !== 0 || gids.status !== 0) throw new Error(`id ${user} failed: ${uid.stderr || gids.stderr}`);
      return {
        name: user,
        uid: intOf(uid.stdout, 'uid'),
        gids: gids.stdout
          .trim()
          .split(/\s+/)
          .map((g) => intOf(g, 'gid')),
      };
    },
    groupName(gid) {
      const r = spawn('getent', ['group', String(gid)]);
      if (r.status !== 0) return String(gid);
      return r.stdout.split(':')[0] ?? String(gid);
    },
    aclPaths(root) {
      const r = spawn('getfacl', ['-R', '-s', '-P', '--absolute-names', root]);
      if (r.status !== 0) throw new Error(`getfacl ${root} failed: ${r.stderr.trim()}`);
      return r.stdout
        .split('\n')
        .filter((l) => l.startsWith('# file: '))
        .map((l) => l.slice('# file: '.length));
    },
    canWrite(user, p) {
      const r = spawn('sudo', ['-n', '-u', user, '/usr/bin/test', '-w', p]);
      if (r.status === 0) return true;
      if (r.status === 1 && r.stderr.trim() === '') return false;
      throw new Error(`sudo test -w ${p} as ${user} failed: ${r.stderr.trim()}`);
    },
    canSearch(user, dir) {
      const r = spawn('sudo', ['-n', '-u', user, '/usr/bin/test', '-x', dir]);
      if (r.status === 0) return true;
      if (r.status === 1 && r.stderr.trim() === '') return false;
      throw new Error(`sudo test -x ${dir} as ${user} failed: ${r.stderr.trim()}`);
    },
    sudoRights(user) {
      const r = spawn('sudo', ['-n', '-l', '-U', user]);
      const text = `${r.stdout}\n${r.stderr}`;
      if (/a password is required/.test(text)) throw new Error('sudo -n -l needs a password');
      return text;
    },
    lingerOn(user) {
      return fs.existsSync(`/var/lib/systemd/linger/${user}`);
    },
    cronDenied(user) {
      try {
        return fs
          .readFileSync('/etc/cron.deny', 'utf8')
          .split('\n')
          .some((l) => l.trim() === user);
      } catch {
        return false;
      }
    },
    hasCrontab(user) {
      const file = crontabSpoolPath(user);
      const r = spawn('sudo', ['-n', 'test', '-e', file]);
      if (r.status === 0) return true;
      if (r.status === 1 && r.stderr.trim() === '') return false;
      throw new Error(`sudo test -e ${file} failed: ${r.stderr.trim()}`);
    },
    secretFile(p) {
      const r = spawn('sudo', ['-n', 'stat', '-c', '%U %a', p]);
      if (r.status === 0) {
        const [owner, mode] = r.stdout.trim().split(' ');
        if (!owner || !mode) throw new Error(`unexpected stat output for ${p}: ${r.stdout.trim()}`);
        return { owner, mode: parseInt(mode, 8) };
      }
      if (/No such file/.test(r.stderr)) return null;
      throw new Error(`sudo stat ${p} failed: ${r.stderr.trim()}`);
    },
    processes(user) {
      const uid = spawn('id', ['-u', user]);
      if (uid.status !== 0) throw new Error(`id -u ${user} failed: ${uid.stderr.trim()}`);
      const want = intOf(uid.stdout, 'uid');
      const out: WorkerProcesses = { host: [], container: [] };
      for (const p of readProcTable()) {
        if (p.uid !== want) continue;
        if (p.container === true) out.container.push({ pid: p.pid, command: p.command ?? '' });
        else out.host.push(p.pid);
      }
      return out;
    },
    gitConfigFiles() {
      const r = spawn('git', ['config', '--list', '--show-origin'], '/');
      if (r.status !== 0) throw new Error(`git config --list failed: ${r.stderr.trim()}`);
      const files = new Set<string>();
      for (const line of r.stdout.split('\n')) {
        const origin = line.split('\t')[0] ?? '';
        if (origin.startsWith('file:')) files.add(origin.slice('file:'.length));
      }
      return [...files];
    },
    ownerPath() {
      const r = spawn('/bin/bash', ['-lc', 'printf %s "$PATH"'], '/');
      if (r.status !== 0) throw new Error(`login shell PATH read failed: ${r.stderr.trim()}`);
      return r.stdout.split(':').filter((d) => d !== '');
    },
  };
}

export function realFs(): AuditFs {
  return {
    lstat(p) {
      let st: fs.Stats;
      try {
        st = fs.lstatSync(p);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT' || (err as NodeJS.ErrnoException).code === 'ENOTDIR') {
          return null;
        }
        throw err;
      }
      const kind = st.isSymbolicLink() ? 'symlink' : st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other';
      return { uid: st.uid, gid: st.gid, mode: st.mode & 0o7777, dev: st.dev, kind };
    },
    readdir(p) {
      return fs.readdirSync(p);
    },
    readlink(p) {
      try {
        return fs.readlinkSync(p);
      } catch {
        return null;
      }
    },
    realpath(p) {
      try {
        return fs.realpathSync(p);
      } catch {
        return null;
      }
    },
  };
}

export function main(argv: string[], deps?: Partial<AuditDeps>): Promise<number> {
  return Promise.resolve(mainSync(argv, deps));
}

function mainSync(argv: string[], deps?: Partial<AuditDeps>): number {
  const stdout = deps?.stdout ?? ((t: string) => void process.stdout.write(t));
  const stderr = deps?.stderr ?? ((t: string) => void process.stderr.write(t));
  let expectIdle = false;
  let json = false;
  for (const arg of argv) {
    if (arg === '--expect-idle') expectIdle = true;
    else if (arg === '--json') json = true;
    else {
      stderr(`ownership-audit: unknown argument ${arg}\n`);
      return 2;
    }
  }
  let findings: Finding[];
  try {
    findings = runAudit(deps?.fs ?? realFs(), deps?.probe ?? realProbe(), { expectIdle });
  } catch (err) {
    stderr(`ownership-audit: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }
  const counts = countsOf(findings);
  if (json) {
    const body: AuditJson = { findings, counts };
    stdout(JSON.stringify(body) + '\n');
  } else {
    stdout(formatReport(findings));
  }
  return counts.fail > 0 ? 1 : 0;
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
