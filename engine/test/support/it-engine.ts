import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { EngineClient } from '../../src/api/client.js';
import type { MethodName, ParamsOf, ResultOf } from '../../src/api/contract.js';
import { runCommand, startProcess, type RunningProcess } from '../../src/exec.js';
import type { HttpMethod } from '../../src/gitlab/transport.js';
import { runGit } from '../../src/workspace/git.js';
import { FakeGitLab } from './fake-gitlab.js';
import { startLocalServer, type LocalServer } from './local-http.js';
import type { Scenario } from './scripted-claude.js';

export const SUPPORT_DIR = import.meta.dirname;
export const REPO_ROOT = path.resolve(SUPPORT_DIR, '../../../..');
export const HOST_JS = path.join(SUPPORT_DIR, 'engine-host.js');
export const SCRIPTED_CLAUDE_JS = path.join(SUPPORT_DIR, 'scripted-claude.js');
export const MAIN_JS = path.resolve(SUPPORT_DIR, '../../src/main.js');

export const ION = 'metarouter/ion';

export function builtEnginePresent(): boolean {
  return fs.existsSync(HOST_JS) && fs.existsSync(SCRIPTED_CLAUDE_JS) && fs.existsSync(MAIN_JS);
}

export function serveGitLab(fake: FakeGitLab): Promise<LocalServer> {
  return startLocalServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    fake
      .send({
        method: req.method as HttpMethod,
        path: url.pathname.replace(/^\//, ''),
        query: [...url.searchParams.entries()],
        ...(req.body === '' ? {} : { body: JSON.parse(req.body) as unknown }),
        accept: req.headers.accept === 'text/plain' ? 'text' : 'json',
      })
      .then(
        (r) => {
          res.writeHead(r.status, r.headers);
          res.end(r.body);
        },
        (err: unknown) => {
          res.writeHead(500);
          res.end(String(err));
        },
      );
  });
}

export interface GitMr {
  iid: number;
  branch: string;
  sha: string;
}

export interface ItEngineOptions {
  fake: FakeGitLab;
  seed?: boolean;
  pipelinesMode?: 'dry-run' | 'live';
  job?: 'pipelines' | 'mr-comments';
  scenarios?: Scenario[];
  mrs?: { iid: number; project?: string }[];
}

export interface LogEntry {
  pid: number;
  call?: string;
  raw?: string;
  args?: Record<string, unknown>;
  params?: Record<string, unknown>;
  isError?: boolean;
  text?: string;
  ok?: boolean;
  result?: unknown;
  error?: string;
  done?: boolean;
}

const git = (dir: string, args: readonly string[]): Promise<string> =>
  runGit(['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
    config: { 'protocol.file.allow': 'always' },
  });

function unlockTree(dir: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(dir);
  } catch {
    return;
  }
  if (!stat.isDirectory()) return;
  fs.chmodSync(dir, 0o700);
  for (const name of fs.readdirSync(dir)) unlockTree(path.join(dir, name));
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export class ItEngine {
  readonly root: string;
  readonly home: string;
  readonly checkout: string;
  readonly claudeDir: string;
  readonly binDir: string;
  readonly gitRoot: string;
  readonly socketPath: string;
  readonly mrs = new Map<number, GitMr>();
  server: LocalServer | null = null;
  proc: RunningProcess | null = null;
  exit: Promise<number> | null = null;
  output: string[] = [];
  private clients: EngineClient[] = [];
  repoDir = '';
  private readonly seen = new Set<number>();

  private constructor(readonly opts: ItEngineOptions) {
    this.root = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-it-'));
    this.home = path.join(this.root, 'home');
    this.checkout = path.join(this.root, 'checkout');
    this.claudeDir = path.join(this.root, 'claude');
    this.binDir = path.join(this.root, 'bin');
    this.gitRoot = path.join(this.root, 'git');
    this.socketPath = path.join(this.root, 'app-support', 'engine.sock');
  }

  static async create(opts: ItEngineOptions): Promise<ItEngine> {
    const it = new ItEngine(opts);
    await it.prepare();
    return it;
  }

  private async prepare(): Promise<void> {
    for (const d of [this.home, this.claudeDir, this.binDir, path.join(this.root, 'tmp')]) {
      fs.mkdirSync(d, { recursive: true });
    }
    fs.cpSync(path.join(REPO_ROOT, 'jobs'), path.join(this.checkout, 'jobs'), { recursive: true });
    for (const key of ['reviews', 'mr-comments', 'pipelines', 'rebases']) {
      const file = path.join(this.checkout, 'jobs', key, 'job.md');
      let text = fs.readFileSync(file, 'utf8');
      const active = key === (this.opts.job ?? 'pipelines');
      text = text.replace(/^enabled: .*$/m, `enabled: ${active ? 'true' : 'false'}`);
      if (active) {
        text = text.replace(/^schedule: .*$/m, 'schedule: "* * * * *"');
        text = text.replace(/^mode: .*$/m, `mode: ${this.opts.pipelinesMode ?? 'dry-run'}`);
      }
      fs.writeFileSync(file, text);
    }
    await git(this.root, ['init', '--quiet', '--initial-branch=master', this.checkout]);
    await git(this.checkout, ['add', '-A']);
    await git(this.checkout, ['commit', '--quiet', '-m', 'jobs']);

    fs.mkdirSync(path.join(this.root, 'app-support'), { recursive: true });
    fs.writeFileSync(
      path.join(this.root, 'app-support', 'settings.json'),
      `${JSON.stringify(
        {
          version: 1,
          run_limits: { mac: 2 },
          checkout_path: this.checkout,
          repos: [{ project: ION, default_branch: 'master', test_only: false }],
          bartleby: { ssh_host: 'bartleby.invalid' },
        },
        null,
        2,
      )}\n`,
    );

    fs.mkdirSync(path.join(this.gitRoot, 'metarouter'), { recursive: true });
    this.repoDir = path.join(this.gitRoot, 'metarouter', 'ion');
    await git(this.root, ['init', '--quiet', '--initial-branch=master', this.repoDir]);
    fs.writeFileSync(path.join(this.repoDir, 'README.md'), 'base\n');
    await git(this.repoDir, ['add', '-A']);
    await git(this.repoDir, ['commit', '--quiet', '-m', 'base']);

    fs.writeFileSync(
      path.join(this.binDir, 'claude'),
      `#!/bin/sh\nSCRIPTED_CLAUDE_DIR='${this.claudeDir}'; export SCRIPTED_CLAUDE_DIR\nexec '${process.execPath}' '${SCRIPTED_CLAUDE_JS}' "$@"\n`,
      { mode: 0o755 },
    );
    this.setScenarios(this.opts.scenarios ?? [{ steps: [] }]);
    this.server = await serveGitLab(this.opts.fake);
  }

  async addMr(iid: number, name?: string): Promise<GitMr> {
    const branch = name ?? `feat-${iid}`;
    await git(this.repoDir, ['checkout', '--quiet', '-b', branch, 'master']);
    fs.writeFileSync(path.join(this.repoDir, `change-${iid}.txt`), `change ${iid}\n`);
    await git(this.repoDir, ['add', '-A']);
    await git(this.repoDir, ['commit', '--quiet', '-m', `change ${iid}`]);
    const sha = (await git(this.repoDir, ['rev-parse', 'HEAD'])).trim();
    await git(this.repoDir, ['update-ref', `refs/merge-requests/${iid}/head`, sha]);
    await git(this.repoDir, ['checkout', '--quiet', 'master']);
    const mr = { iid, branch, sha };
    this.mrs.set(iid, mr);
    return mr;
  }

  setScenarios(scenarios: Scenario[]): void {
    fs.writeFileSync(path.join(this.claudeDir, 'scenarios.json'), JSON.stringify(scenarios));
  }

  marker(name: string): string {
    return path.join(this.claudeDir, 'markers', name);
  }

  release(): void {
    fs.mkdirSync(path.join(this.claudeDir, 'markers'), { recursive: true });
    fs.writeFileSync(this.marker('release'), '');
  }

  clearMarkers(): void {
    this.startedPids();
    fs.rmSync(path.join(this.claudeDir, 'markers'), { recursive: true, force: true });
  }

  startedPids(): number[] {
    const dir = path.join(this.claudeDir, 'markers');
    if (!fs.existsSync(dir)) return [];
    const pids = fs
      .readdirSync(dir)
      .filter((f) => f.startsWith('started-'))
      .map((f) => Number(f.slice('started-'.length)));
    for (const pid of pids) this.seen.add(pid);
    return pids;
  }

  allStartedPids(): number[] {
    this.startedPids();
    return [...this.seen];
  }

  log(): LogEntry[] {
    const file = path.join(this.claudeDir, 'log.jsonl');
    if (!fs.existsSync(file)) return [];
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter((l) => l !== '')
      .map((l) => JSON.parse(l) as LogEntry);
  }

  start(): Promise<void> {
    if (this.server === null) throw new Error('the engine rig was closed');
    this.output = [];
    let ready: (v: void) => void = () => undefined;
    const readyP = new Promise<void>((r) => (ready = r));
    this.proc = startProcess(process.execPath, [HOST_JS], {
      cwd: this.root,
      env: {
        PATH: `${this.binDir}:/usr/bin:/bin:${path.dirname(process.execPath)}`,
        HOME: this.home,
        TMPDIR: path.join(this.root, 'tmp'),
        FRIDAY_ROOT: this.root,
        IT_GITLAB_URL: this.server.url,
        IT_GIT_REMOTES: this.gitRoot,
        ...(this.opts.seed === true ? { IT_SEED: '1' } : {}),
      },
      onStdoutLine: (l) => {
        this.output.push(l);
        if (l.startsWith('READY ')) ready();
      },
      onStderrLine: (l) => this.output.push(`stderr: ${l}`),
      timeoutMs: 20 * 60_000,
    });
    this.exit = this.proc.result.then((r) => r.code);
    return Promise.race([
      readyP,
      this.exit.then((code) => {
        throw new Error(`The engine exited with ${code} before it was ready:\n${this.output.join('\n')}`);
      }),
      sleep(30_000).then(() => {
        throw new Error(`The engine was not ready in 30 s:\n${this.output.join('\n')}`);
      }),
    ]);
  }

  client(): EngineClient {
    const c = new EngineClient({ socketPath: this.socketPath, timeoutMs: 15_000 });
    this.clients.push(c);
    return c;
  }

  async call<M extends MethodName>(method: M, params: ParamsOf<M>): Promise<ResultOf<M>> {
    const c = this.client();
    try {
      return await c.call(method, params);
    } finally {
      await c.close();
    }
  }

  get pid(): number {
    const pid = this.proc?.pid;
    if (pid === undefined) throw new Error('the engine is not running');
    return pid;
  }

  async terminate(): Promise<number> {
    process.kill(this.pid, 'SIGTERM');
    return this.waitExit(30_000);
  }

  async crash(): Promise<void> {
    process.kill(this.pid, 'SIGKILL');
    await this.waitExit(10_000);
  }

  private async waitExit(ms: number): Promise<number> {
    const exit = this.exit;
    if (exit === null) throw new Error('the engine is not running');
    const code = await Promise.race([exit, sleep(ms).then(() => -999)]);
    if (code === -999) throw new Error(`The engine did not exit in ${ms} ms:\n${this.output.slice(-20).join('\n')}`);
    this.proc = null;
    this.exit = null;
    return code;
  }

  engineLog(): string {
    const file = path.join(this.root, 'logs', 'engine.log');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  }

  async waitUntil<T>(
    what: string,
    probe: () => Promise<T | undefined | false> | T | undefined | false,
    ms = 90_000,
  ): Promise<T> {
    const end = Date.now() + ms;
    for (;;) {
      const v = await probe();
      if (v !== undefined && v !== false) return v;
      if (Date.now() > end) {
        throw new Error(
          `Timed out after ${ms} ms waiting for ${what}.\nEngine output:\n${this.output.slice(-15).join('\n')}\nEngine log tail:\n${this.engineLog().split('\n').slice(-25).join('\n')}`,
        );
      }
      await sleep(250);
    }
  }

  async lingering(): Promise<string[]> {
    const res = await runCommand('ps', ['-x', '-Eww', '-o', 'pid=,command=']);
    return res.stdout
      .split('\n')
      .filter((l) => !/^\s*\d+\s+ps\s/.test(l))
      .filter((l) => l.includes(`FRIDAY_ROOT=${this.root}`) || l.includes(this.claudeDir))
      .map((l) => l.slice(0, 160));
  }

  async close(): Promise<void> {
    if (this.proc !== null) {
      try {
        process.kill(this.pid, 'SIGKILL');
      } catch {
        // already gone
      }
      await Promise.race([this.exit, sleep(5_000)]);
      this.proc = null;
    }
    for (const pid of this.allStartedPids()) {
      for (const target of [-pid, pid]) {
        try {
          process.kill(target, 'SIGKILL');
        } catch {
          // already gone
        }
      }
    }
    for (const c of this.clients) await c.close().catch(() => undefined);
    await this.server?.close();
    this.server = null;
    unlockTree(this.root);
    fs.rmSync(this.root, { recursive: true, force: true });
  }

  rows<T>(sql: string): T[] {
    const db = new Database(path.join(this.root, 'app-support', 'friday.db'), { readonly: true });
    try {
      return db.prepare(sql).all() as T[];
    } finally {
      db.close();
    }
  }
}
