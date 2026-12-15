import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runCommandOk } from '../../src/exec.js';
import { BRANCH_PREFIX, MAIN_BRANCH, assertFixtureRemote } from './config.js';

type Run = typeof runCommandOk;

export class WorkClone {
  private constructor(
    readonly dir: string,
    private readonly run: Run,
    private readonly env: NodeJS.ProcessEnv,
  ) {}

  static async open(remote: string, run: Run = runCommandOk, env: NodeJS.ProcessEnv = process.env): Promise<WorkClone> {
    assertFixtureRemote(remote);
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-fixtures-'));
    try {
      await run('git', ['clone', '--quiet', remote, dir], { env, timeoutMs: 120_000 });
    } catch (e) {
      await fs.rm(dir, { recursive: true, force: true });
      throw e;
    }
    return new WorkClone(dir, run, env);
  }

  private git(args: readonly string[], timeoutMs = 120_000): Promise<string> {
    return this.run('git', ['-C', this.dir, ...args], { env: this.env, timeoutMs });
  }

  async isEmpty(): Promise<boolean> {
    try {
      await this.git(['rev-parse', '--verify', '--quiet', 'HEAD']);
      return false;
    } catch {
      return true;
    }
  }

  async checkout(branch: string, opts: { create?: boolean; from?: string } = {}): Promise<void> {
    if (opts.create) {
      if (await this.isEmpty()) {
        await this.git(['symbolic-ref', 'HEAD', `refs/heads/${branch}`]);
        return;
      }
      await this.git(['checkout', '--quiet', '-b', branch, ...(opts.from ? [opts.from] : [])]);
      return;
    }
    await this.git(['checkout', '--quiet', branch]);
  }

  async readFile(rel: string): Promise<string | undefined> {
    try {
      return await fs.readFile(path.join(this.dir, rel), 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw e;
    }
  }

  async replaceTree(files: ReadonlyMap<string, string>): Promise<void> {
    for (const entry of await fs.readdir(this.dir)) {
      if (entry !== '.git') await fs.rm(path.join(this.dir, entry), { recursive: true, force: true });
    }
    await this.writeFiles(files);
  }

  async writeFiles(files: ReadonlyMap<string, string>): Promise<void> {
    for (const [rel, text] of files) {
      const full = path.resolve(this.dir, rel);
      if (!full.startsWith(`${this.dir}${path.sep}`)) throw new Error(`Refusing to write outside the clone: ${rel}`);
      await fs.mkdir(path.dirname(full), { recursive: true });
      await fs.writeFile(full, text);
    }
  }

  async commitAll(title: string, opts: { force?: boolean } = {}): Promise<string | null> {
    await this.git(['add', ...(opts.force ? ['--force'] : []), '-A']);
    if ((await this.git(['status', '--porcelain'])).trim() === '') return null;
    await this.git(['commit', '--quiet', '--no-verify', '-m', title]);
    return (await this.git(['rev-parse', 'HEAD'])).trim();
  }

  async head(): Promise<string> {
    return (await this.git(['rev-parse', 'HEAD'])).trim();
  }

  async push(branch: string): Promise<void> {
    await this.git(['push', '--quiet', 'origin', `refs/heads/${branch}:refs/heads/${branch}`]);
  }

  async remoteBranches(): Promise<string[]> {
    const out = await this.git(['ls-remote', '--heads', 'origin']);
    return out
      .split('\n')
      .map((line) => line.split('\t')[1] ?? '')
      .filter((ref) => ref.startsWith(`refs/heads/${BRANCH_PREFIX}`))
      .map((ref) => ref.slice('refs/heads/'.length));
  }

  async deleteRemoteBranch(branch: string): Promise<void> {
    if (!branch.startsWith(BRANCH_PREFIX) || branch === MAIN_BRANCH) {
      throw new Error(`Refusing to delete branch "${branch}": only ${BRANCH_PREFIX} branches may be removed`);
    }
    await this.git(['push', '--quiet', 'origin', '--delete', branch]);
  }

  async dispose(): Promise<void> {
    await fs.rm(this.dir, { recursive: true, force: true });
  }
}
