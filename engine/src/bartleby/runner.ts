import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  BARTLEBY_AGENT_PATH,
  BARTLEBY_CLAUDE,
  BARTLEBY_GIT_CONFIG,
  BARTLEBY_LAYOUT,
  BARTLEBY_NODE,
  BARTLEBY_USERS,
  ION_ENV_DIR,
  ION_ENV_FILES,
  WORKER_CLAUDE_TOKEN_FILE,
} from './layout.js';
import {
  BUNDLE_MAX_BYTES,
  BUNDLE_PATH,
  HANDLE_RE,
  OUTBOX_MAX_BYTES,
  OUTBOX_PATH,
  RESUME_MARKER,
  RUNNER_EXIT,
  RUNNER_PROTOCOL,
  RUN_KEY_RE,
  handleOfRunKey,
  type HandbackFiles,
  type RemoteFileInfo,
  type RunnerConfig,
} from './protocol.js';

export type RunnerLayout = { -readonly [K in keyof typeof BARTLEBY_LAYOUT]: string };

export interface ProcInfo {
  pid: number;
  ppid: number;
  uid: number;
}

export interface RunnerSpawnOptions {
  cwd: string;
  env: Record<string, string>;
  stdinFile?: string;
  timeoutMs?: number;
  inherit?: boolean;
}

export interface RunnerSpawnResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface RunnerOutput {
  write(chunk: string | Uint8Array, cb?: (err?: Error | null) => void): unknown;
}

export interface RunnerSys {
  layout: RunnerLayout;
  claudeBin: string;
  nodePath: string;
  tokenFile: string;
  ionEnvDir: string;
  gitConfig: string;
  agentPath: string;
  allowFileUrl?: boolean;
  uid: number;
  pid: number;
  ids(name: string): { uid: number; gid: number };
  procs(): ProcInfo[];
  environ(pid: number): string[] | null;
  kill(pid: number, sig: NodeJS.Signals): void;
  sleep(ms: number): Promise<void>;
  spawn(cmd: string, args: string[], o: RunnerSpawnOptions): Promise<RunnerSpawnResult>;
  stdout: RunnerOutput;
  stderr: RunnerOutput;
}

export class RunnerExit extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

export class SweepError extends RunnerExit {
  constructor(message: string) {
    super(RUNNER_EXIT.sweepFailed, message);
  }
}

export class ResumeOpenError extends RunnerExit {
  constructor(message = 'A Bartleby Resume session is open.') {
    super(RUNNER_EXIT.resumeOpen, message);
  }
}

const USER_SETTINGS_FILES = ['settings.json', 'settings.local.json', 'CLAUDE.md'];
const USER_SETTINGS_FOLDERS = ['skills', 'agents', 'commands', 'hooks', 'plugins'];
const CLONE_URL_RE = /^https:\/\/gitlab\.com\/[\w.-]+(\/[\w.-]+)+\.git$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]+$/;
const SWEEP_ROUNDS = 10;
const SWEEP_WAIT_MS = 200;
const CLONE_TIMEOUT_MS = 30 * 60_000;
const STDERR_KEEP = 8192;

function bad(message: string): RunnerExit {
  return new RunnerExit(RUNNER_EXIT.badConfig, message);
}

function usage(message: string): RunnerExit {
  return new RunnerExit(RUNNER_EXIT.usage, message);
}

function out(sys: RunnerSys, value: unknown): void {
  sys.stdout.write(`${JSON.stringify(value)}\n`);
}

function procsByParent(procs: readonly ProcInfo[]): Map<number, number[]> {
  const map = new Map<number, number[]>();
  for (const p of procs) map.set(p.ppid, [...(map.get(p.ppid) ?? []), p.pid]);
  return map;
}

function descendantsOf(procs: readonly ProcInfo[], roots: Iterable<number>): Set<number> {
  const children = procsByParent(procs);
  const seen = new Set<number>();
  const queue = [...roots];
  for (let pid = queue.pop(); pid !== undefined; pid = queue.pop()) {
    for (const child of children.get(pid) ?? []) {
      if (!seen.has(child)) {
        seen.add(child);
        queue.push(child);
      }
    }
  }
  return seen;
}

function ancestorsOf(procs: readonly ProcInfo[], pid: number): Set<number> {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const seen = new Set<number>();
  for (let cur = byPid.get(pid)?.ppid; cur !== undefined && cur > 0 && !seen.has(cur); cur = byPid.get(cur)?.ppid) {
    seen.add(cur);
  }
  return seen;
}

function workerProcs(sys: RunnerSys, procs: readonly ProcInfo[]): ProcInfo[] {
  const worker = sys.ids(BARTLEBY_USERS.worker).uid;
  const skip = new Set<number>([sys.pid, ...ancestorsOf(procs, sys.pid), ...descendantsOf(procs, [sys.pid])]);
  return procs.filter((p) => p.uid === worker && !skip.has(p.pid));
}

function resumeHandle(environ: readonly string[] | null): string | null {
  if (environ === null) return null;
  const prefix = `${RESUME_MARKER}=`;
  for (const entry of environ) {
    if (!entry.startsWith(prefix)) continue;
    const value = entry.slice(prefix.length);
    if (HANDLE_RE.test(value)) return value;
  }
  return null;
}

export function resumeSessions(sys: RunnerSys): { pid: number; handle: string }[] {
  const found: { pid: number; handle: string }[] = [];
  for (const p of workerProcs(sys, sys.procs())) {
    const handle = resumeHandle(sys.environ(p.pid));
    if (handle !== null) found.push({ pid: p.pid, handle });
  }
  return found;
}

function signal(sys: RunnerSys, pid: number, sig: NodeJS.Signals): void {
  try {
    sys.kill(pid, sig);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e;
  }
}

export async function sweepProcesses(sys: RunnerSys, o: { spareResume: boolean }): Promise<{ ended: number }> {
  const sessions = resumeSessions(sys);
  if (!o.spareResume && sessions.length > 0)
    throw new ResumeOpenError(`${sessions.length} Bartleby Resume session(s) are open.`);
  const ended = new Set<number>();
  let remaining = 0;
  for (let round = 0; round < SWEEP_ROUNDS; round++) {
    const procs = sys.procs();
    const spared = o.spareResume
      ? new Set([
          ...sessions.map((s) => s.pid),
          ...descendantsOf(
            procs,
            sessions.map((s) => s.pid),
          ),
        ])
      : new Set<number>();
    const targets = workerProcs(sys, procs).filter((p) => !spared.has(p.pid));
    remaining = targets.length;
    if (remaining === 0) return { ended: ended.size };
    for (const p of targets) signal(sys, p.pid, 'SIGSTOP');
    for (const p of targets) {
      signal(sys, p.pid, 'SIGKILL');
      ended.add(p.pid);
    }
    await sys.sleep(SWEEP_WAIT_MS);
  }
  const left = workerProcs(sys, sys.procs()).length;
  throw new SweepError(`${left} quickwin processes did not end`);
}

function requireRole(sys: RunnerSys, role: 'owner' | 'worker'): void {
  const user = role === 'owner' ? BARTLEBY_USERS.owner : BARTLEBY_USERS.worker;
  if (sys.uid !== sys.ids(user).uid) throw usage(`The ${role} commands run only as ${user}.`);
}

function wantArgs(rest: readonly string[], n: number): void {
  if (rest.length !== n) throw usage(`Expected ${n} argument(s), got ${rest.length}.`);
}

function runKeyArg(rest: readonly string[]): string {
  wantArgs(rest, 1);
  const key = rest[0] as string;
  if (!RUN_KEY_RE.test(key)) throw usage(`"${key}" is not a run key.`);
  return key;
}

function handleArg(value: string | undefined): string {
  if (value === undefined || !HANDLE_RE.test(value)) throw usage(`"${value ?? ''}" is not a task handle.`);
  return value;
}

function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

function fileInfo(p: string): RemoteFileInfo | null {
  const st = lstatOrNull(p);
  if (st === null) return null;
  return { kind: st.isSymbolicLink() ? 'symlink' : st.isFile() ? 'file' : 'other', size: st.size };
}

function checkOwned(sys: RunnerSys, p: string, kind: 'dir' | 'file'): void {
  const st = lstatOrNull(p);
  if (st === null) throw bad(`${p} does not exist.`);
  if (st.isSymbolicLink()) throw bad(`${p} is a symlink.`);
  if (kind === 'dir' ? !st.isDirectory() : !st.isFile())
    throw bad(`${p} is not a ${kind === 'dir' ? 'folder' : 'file'}.`);
  if (st.uid !== sys.ids(BARTLEBY_USERS.owner).uid) throw bad(`${p} is not owned by ${BARTLEBY_USERS.owner}.`);
  if ((st.mode & 0o022) !== 0) throw bad(`${p} is writable by someone other than ${BARTLEBY_USERS.owner}.`);
}

function isStringRecord(v: unknown): v is Record<string, string> {
  return (
    typeof v === 'object' && v !== null && !Array.isArray(v) && Object.values(v).every((x) => typeof x === 'string')
  );
}

function readConfig(sys: RunnerSys, runKey: string): RunnerConfig {
  const dir = path.join(sys.layout.runs, runKey);
  checkOwned(sys, dir, 'dir');
  const file = path.join(dir, 'run.json');
  checkOwned(sys, file, 'file');
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw bad(`run.json does not parse: ${(e as Error).message}`);
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw bad('run.json is not an object.');
  const c = raw as Record<string, unknown>;
  const handle = handleOfRunKey(runKey);
  if (c['protocol'] !== RUNNER_PROTOCOL) throw bad('run.json has the wrong protocol.');
  if (c['runKey'] !== runKey) throw bad('run.json names a different run.');
  if (c['handle'] !== handle) throw bad('run.json names a different task.');
  if (c['workDir'] !== path.join(sys.layout.work, handle)) throw bad('run.json has an unexpected work folder.');
  if (c['tmpDir'] !== `${path.join(sys.layout.work, handle)}.tmp`) throw bad('run.json has an unexpected temp folder.');
  if (typeof c['ionEnv'] !== 'boolean') throw bad('run.json ionEnv is not a boolean.');
  if (!Array.isArray(c['argv']) || !c['argv'].every((a) => typeof a === 'string'))
    throw bad('run.json argv is invalid.');
  if (!isStringRecord(c['env'])) throw bad('run.json env is invalid.');
  const clone = c['clone'];
  if (clone !== null) {
    if (typeof clone !== 'object' || Array.isArray(clone)) throw bad('run.json clone is invalid.');
    const { url, branch } = clone as Record<string, unknown>;
    if (typeof url !== 'string' || typeof branch !== 'string') throw bad('run.json clone is invalid.');
    const urlOk =
      CLONE_URL_RE.test(url) || (sys.allowFileUrl === true && (url.startsWith('/') || url.startsWith('file://')));
    if (!urlOk) throw bad(`The clone address ${url} is not allowed.`);
    if (!BRANCH_RE.test(branch) || branch.startsWith('-')) throw bad(`The branch ${branch} is not allowed.`);
  }
  return raw as RunnerConfig;
}

function removeUserSettings(sys: RunnerSys): void {
  const dir = path.join(sys.layout.workerHome, '.claude');
  for (const f of USER_SETTINGS_FILES) fs.rmSync(path.join(dir, f), { force: true });
  for (const f of USER_SETTINGS_FOLDERS) fs.rmSync(path.join(dir, f), { recursive: true, force: true });
}

function gitEnv(sys: RunnerSys): Record<string, string> {
  return {
    HOME: sys.layout.workerHome,
    PATH: sys.agentPath,
    GIT_CONFIG_GLOBAL: sys.gitConfig,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
  };
}

async function prepare(sys: RunnerSys, runKey: string): Promise<void> {
  await sweepProcesses(sys, { spareResume: false });
  removeUserSettings(sys);
  const cfg = readConfig(sys, runKey);
  fs.rmSync(cfg.workDir, { recursive: true, force: true });
  fs.rmSync(cfg.tmpDir, { recursive: true, force: true });
  fs.mkdirSync(sys.layout.work, { recursive: true });
  let head: string | null = null;
  if (cfg.clone !== null) {
    const res = await sys.spawn(
      'git',
      ['clone', '--no-tags', '--branch', cfg.clone.branch, '--', cfg.clone.url, cfg.workDir],
      {
        cwd: sys.layout.work,
        env: gitEnv(sys),
        timeoutMs: CLONE_TIMEOUT_MS,
      },
    );
    if (res.code !== 0) {
      const tail = res.stderr.slice(-STDERR_KEEP);
      const missing = /Remote branch .* not found|not found in upstream/i.test(tail);
      throw new RunnerExit(
        missing ? RUNNER_EXIT.branchMissing : RUNNER_EXIT.cloneFailed,
        missing ? `The branch ${cfg.clone.branch} is not on the remote.` : `git clone failed: ${tail.trim()}`,
      );
    }
  } else {
    fs.mkdirSync(cfg.workDir, { recursive: true });
  }
  if (cfg.ionEnv) {
    for (const rel of ION_ENV_FILES) {
      const from = path.join(sys.ionEnvDir, rel);
      const to = path.join(cfg.workDir, rel);
      if (!fs.existsSync(from)) throw bad(`The Ion environment file ${from} is missing.`);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to);
      fs.chmodSync(to, 0o600);
    }
  }
  fs.mkdirSync(path.join(cfg.workDir, '.friday'), { recursive: true });
  fs.mkdirSync(cfg.tmpDir, { recursive: true });
  if (cfg.clone !== null) {
    const exclude = path.join(cfg.workDir, '.git', 'info', 'exclude');
    fs.mkdirSync(path.dirname(exclude), { recursive: true });
    fs.appendFileSync(exclude, '\n/.friday/\n');
    const rev = await sys.spawn('git', ['-C', cfg.workDir, 'rev-parse', 'HEAD'], {
      cwd: cfg.workDir,
      env: gitEnv(sys),
    });
    if (rev.code === 0) head = rev.stdout.trim();
  }
  out(sys, { head });
}

function checkArgv(argv: readonly string[]): void {
  const at = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i < 0 ? undefined : argv[i + 1];
  };
  if (at('--permission-mode') !== 'dontAsk') throw bad('The arguments lack --permission-mode dontAsk.');
  if (at('--setting-sources') !== '') throw bad('The arguments lack --setting-sources "".');
  if (!argv.includes('--strict-mcp-config')) throw bad('The arguments lack --strict-mcp-config.');
}

async function runClaude(sys: RunnerSys, runKey: string): Promise<number> {
  const cfg = readConfig(sys, runKey);
  removeUserSettings(sys);
  checkArgv(cfg.argv);
  const promptFile = path.join(sys.layout.runs, runKey, 'prompt.md');
  checkOwned(sys, promptFile, 'file');
  let token: string;
  try {
    token = fs.readFileSync(sys.tokenFile, 'utf8').trim();
  } catch {
    throw new RunnerExit(RUNNER_EXIT.tokenMissing, 'The Claude login token file is missing.');
  }
  if (token === '') throw new RunnerExit(RUNNER_EXIT.tokenMissing, 'The Claude login token file is empty.');
  const res = await sys.spawn(sys.claudeBin, cfg.argv, {
    cwd: cfg.workDir,
    env: { ...cfg.env, CLAUDE_CODE_OAUTH_TOKEN: token },
    stdinFile: promptFile,
    inherit: true,
  });
  return res.code;
}

function handbackFiles(sys: RunnerSys, handle: string): HandbackFiles {
  const root = path.join(sys.layout.work, handle);
  return { outbox: fileInfo(path.join(root, OUTBOX_PATH)), bundle: fileInfo(path.join(root, BUNDLE_PATH)) };
}

function writeChunk(sys: RunnerSys, chunk: Uint8Array): Promise<void> {
  return new Promise((resolve, reject) => {
    sys.stdout.write(chunk, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

async function readOut(sys: RunnerSys, handle: string, which: string | undefined): Promise<void> {
  if (which !== 'outbox' && which !== 'bundle') throw usage('read needs outbox or bundle.');
  const root = path.join(sys.layout.work, handle);
  for (const p of [root, path.join(root, '.friday')]) {
    const st = lstatOrNull(p);
    if (st === null) throw new RunnerExit(RUNNER_EXIT.notFound, `${p} does not exist.`);
    if (!st.isDirectory()) throw bad(`${p} is not a folder.`);
  }
  const file = path.join(root, which === 'outbox' ? OUTBOX_PATH : BUNDLE_PATH);
  const cap = which === 'outbox' ? OUTBOX_MAX_BYTES : BUNDLE_MAX_BYTES;
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw new RunnerExit(RUNNER_EXIT.notFound, `${file} does not exist.`);
    throw bad(`${file} cannot be opened: ${code ?? String(e)}.`);
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw bad(`${file} is not a regular file.`);
    if (st.size > cap) throw bad(`${file} is larger than ${cap} bytes.`);
    const buf = Buffer.allocUnsafe(1 << 20);
    let sent = 0;
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      sent += n;
      if (sent > cap) throw bad(`${file} grew past ${cap} bytes.`);
      await writeChunk(sys, Buffer.from(buf.subarray(0, n)));
    }
  } finally {
    fs.closeSync(fd);
  }
}

function sealWalk(sys: RunnerSys, dir: string, rel: string, gid: number, files: Record<string, string>): void {
  fs.chownSync(dir, -1, gid);
  fs.chmodSync(dir, 0o750);
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const r = rel === '' ? name : `${rel}/${name}`;
    const st = fs.lstatSync(full);
    if (st.isSymbolicLink()) throw bad(`${r} is a symlink.`);
    if (st.isDirectory()) sealWalk(sys, full, r, gid, files);
    else if (st.isFile()) {
      fs.chownSync(full, -1, gid);
      fs.chmodSync(full, 0o640);
      files[r] = createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    } else throw bad(`${r} is not a regular file or folder.`);
  }
}

function nodeReady(sys: RunnerSys): boolean {
  try {
    fs.accessSync(sys.nodePath, fs.constants.X_OK);
    return fs.statSync(sys.nodePath).isFile();
  } catch {
    return false;
  }
}

function seal(sys: RunnerSys, runKey: string): void {
  const dir = path.join(sys.layout.runs, runKey);
  const st = lstatOrNull(dir);
  if (st === null || st.isSymbolicLink() || !st.isDirectory()) throw bad(`${dir} is not a run folder.`);
  const files: Record<string, string> = {};
  sealWalk(sys, dir, '', sys.ids(BARTLEBY_USERS.worker).gid, files);
  out(sys, { files, node: nodeReady(sys) });
}

function ownerCommand(sys: RunnerSys, sub: string | undefined, rest: string[]): number {
  requireRole(sys, 'owner');
  switch (sub) {
    case 'ping':
      wantArgs(rest, 0);
      out(sys, { protocol: RUNNER_PROTOCOL, node: nodeReady(sys) });
      return 0;
    case 'seal':
      seal(sys, runKeyArg(rest));
      return 0;
    case 'remove':
      fs.rmSync(path.join(sys.layout.runs, runKeyArg(rest)), { recursive: true, force: true });
      return 0;
    case 'sweep':
      wantArgs(rest, 0);
      for (const name of fs.existsSync(sys.layout.runs) ? fs.readdirSync(sys.layout.runs) : []) {
        if (RUN_KEY_RE.test(name)) fs.rmSync(path.join(sys.layout.runs, name), { recursive: true, force: true });
      }
      return 0;
    default:
      throw usage(`Unknown owner command "${sub ?? ''}".`);
  }
}

async function workerCommand(sys: RunnerSys, sub: string | undefined, rest: string[]): Promise<number> {
  requireRole(sys, 'worker');
  switch (sub) {
    case 'prepare':
      await prepare(sys, runKeyArg(rest));
      return 0;
    case 'run':
      return runClaude(sys, runKeyArg(rest));
    case 'sessions':
      wantArgs(rest, 0);
      out(sys, { resume: resumeSessions(sys).map((s) => s.handle) });
      return 0;
    case 'stop': {
      wantArgs(rest, 0);
      out(sys, await sweepProcesses(sys, { spareResume: true }));
      return 0;
    }
    case 'finish': {
      const key = runKeyArg(rest);
      await sweepProcesses(sys, { spareResume: false });
      out(sys, handbackFiles(sys, handleOfRunKey(key)));
      return 0;
    }
    case 'read':
      wantArgs(rest, 2);
      await readOut(sys, handleArg(rest[0]), rest[1]);
      return 0;
    case 'list-clones': {
      wantArgs(rest, 0);
      const names = fs.existsSync(sys.layout.work) ? fs.readdirSync(sys.layout.work) : [];
      out(sys, { clones: names.filter((n) => HANDLE_RE.test(n)) });
      return 0;
    }
    case 'remove-clone': {
      wantArgs(rest, 1);
      const handle = handleArg(rest[0]);
      fs.rmSync(path.join(sys.layout.work, handle), { recursive: true, force: true });
      fs.rmSync(`${path.join(sys.layout.work, handle)}.tmp`, { recursive: true, force: true });
      return 0;
    }
    default:
      throw usage(`Unknown worker command "${sub ?? ''}".`);
  }
}

export async function main(argv: string[], sys: RunnerSys = realSys()): Promise<number> {
  try {
    const [role, sub, ...rest] = argv;
    if (role === 'owner') return ownerCommand(sys, sub, rest);
    if (role === 'worker') return await workerCommand(sys, sub, rest);
    throw usage('The first argument must be owner or worker.');
  } catch (e) {
    if (e instanceof RunnerExit) {
      sys.stderr.write(`friday-runner: ${e.message}\n`);
      return e.code;
    }
    sys.stderr.write(`friday-runner: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}

function readProc(pid: number): { uid: number; ppid: number; state: string } | null {
  let text: string;
  try {
    text = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
  } catch {
    return null;
  }
  const uid = /^Uid:\s+(\d+)/m.exec(text);
  const ppid = /^PPid:\s+(\d+)/m.exec(text);
  const state = /^State:\s+(\S)/m.exec(text);
  if (!uid || !ppid) return null;
  return { uid: Number(uid[1]), ppid: Number(ppid[1]), state: state?.[1] ?? '' };
}

function lookupUser(name: string): { uid: number; gid: number } {
  for (const line of fs.readFileSync('/etc/passwd', 'utf8').split('\n')) {
    const f = line.split(':');
    if (f[0] === name) return { uid: Number(f[2]), gid: Number(f[3]) };
  }
  throw new RunnerExit(RUNNER_EXIT.badConfig, `The user ${name} does not exist.`);
}

function realSpawn(cmd: string, args: string[], o: RunnerSpawnOptions): Promise<RunnerSpawnResult> {
  return new Promise((resolve) => {
    const stdinFd = o.stdinFile === undefined ? undefined : fs.openSync(o.stdinFile, 'r');
    const child = spawn(cmd, args, {
      cwd: o.cwd,
      env: o.env,
      detached: true,
      stdio: [stdinFd ?? 'ignore', o.inherit === true ? 'inherit' : 'pipe', o.inherit === true ? 'inherit' : 'pipe'],
    });
    if (stdinFd !== undefined) fs.closeSync(stdinFd);
    const group = (sig: NodeJS.Signals): void => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, sig);
      } catch {
        return;
      }
    };
    const forward = (sig: NodeJS.Signals) => (): void => group(sig);
    const handlers = (['SIGTERM', 'SIGHUP', 'SIGINT'] as const).map((s) => [s, forward(s)] as const);
    for (const [s, h] of handlers) process.on(s, h);
    const timer = o.timeoutMs === undefined ? undefined : setTimeout(() => group('SIGKILL'), o.timeoutMs);
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (d: Buffer) => {
      stdout = (stdout + d.toString('utf8')).slice(-STDERR_KEEP * 4);
    });
    child.stderr?.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString('utf8')).slice(-STDERR_KEEP);
    });
    const done = (code: number): void => {
      if (timer) clearTimeout(timer);
      for (const [s, h] of handlers) process.off(s, h);
      resolve({ code, stdout, stderr });
    };
    child.on('error', (err) => {
      stderr += err.message;
      done(127);
    });
    child.on('close', (code, sig) => {
      done(code ?? (sig === null ? 1 : 128 + (os.constants.signals[sig] ?? 0)));
    });
  });
}

export function realSys(): RunnerSys {
  return {
    layout: { ...BARTLEBY_LAYOUT },
    claudeBin: BARTLEBY_CLAUDE,
    nodePath: BARTLEBY_NODE,
    tokenFile: WORKER_CLAUDE_TOKEN_FILE,
    ionEnvDir: ION_ENV_DIR,
    gitConfig: BARTLEBY_GIT_CONFIG,
    agentPath: BARTLEBY_AGENT_PATH,
    uid: process.getuid?.() ?? -1,
    pid: process.pid,
    ids: lookupUser,
    procs() {
      const list: ProcInfo[] = [];
      for (const name of fs.readdirSync('/proc')) {
        if (!/^\d+$/.test(name)) continue;
        const info = readProc(Number(name));
        if (info === null || info.state === 'Z' || info.state === 'X') continue;
        list.push({ pid: Number(name), ppid: info.ppid, uid: info.uid });
      }
      return list;
    },
    environ(pid) {
      try {
        return fs
          .readFileSync(`/proc/${pid}/environ`, 'utf8')
          .split('\0')
          .filter((e) => e !== '');
      } catch {
        return null;
      }
    },
    kill: (pid, sig) => process.kill(pid, sig),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    spawn: realSpawn,
    stdout: process.stdout,
    stderr: process.stderr,
  };
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(fs.realpathSync(entry)).href) {
  void main(process.argv.slice(2)).then((code) => process.exit(code));
}
