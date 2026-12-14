import fs from 'node:fs';
import path from 'node:path';
import type { GitLabReader } from '../gitlab/client.js';
import { mrDetail } from '../gitlab/queries.js';
import type { Logger } from '../log.js';
import { workRoot } from '../paths.js';
import type { CloneManager } from './clones.js';
import {
  FolderInUseError,
  InvalidHandleError,
  InvalidRefError,
  MrHeadMovedError,
  UnsafeWorkPathError,
  WorktreeDirtyError,
} from './errors.js';
import { assertWorkPath, checkGitVersion, runGit } from './git.js';
import { KeyedMutex } from './mutex.js';

export interface MrTarget {
  project: string;
  iid: number;
}

export interface WorktreeFolder {
  kind: 'worktree';
  handle: string;
  path: string;
  project: string;
  iid: number;
  headSha: string;
  targetBranch: string;
  targetSha: string;
}

export interface ScratchFolder {
  kind: 'scratch';
  handle: string;
  path: string;
}

export type WorkFolder = WorktreeFolder | ScratchFolder;

export type TaskLookup = (handle: string) => { closedAt: string | null } | undefined;

export interface Lease {
  readonly handle: string;
  release(): void;
}

export interface SweepReport {
  removed: string[];
  kept: string[];
  failed: { name: string; error: string }[];
}

export const RESUME_RETENTION_DAYS = 7;
export const HANDLE_RE = /^tk_[a-z2-7]{16}$/;

const DAY_MS = 24 * 60 * 60 * 1000;
const TASK_REF_PREFIX = 'refs/friday/tasks/';

export interface WorkFoldersOptions {
  clones: CloneManager;
  gitlab: GitLabReader;
  root?: string;
  retentionDays?: number;
  now?: () => Date;
  logger?: Logger;
  mutex?: KeyedMutex;
}

interface Layout {
  root: string;
  worktrees: string;
  scratch: string;
}

function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class WorkFolders {
  private readonly clones: CloneManager;
  private readonly gitlab: GitLabReader;
  private readonly rootPath: string;
  private readonly retentionDays: number;
  private readonly now: () => Date;
  private readonly logger: Logger | undefined;
  private readonly mutex: KeyedMutex;
  private readonly leases = new Set<string>();
  private layoutCache: Layout | undefined;

  constructor(opts: WorkFoldersOptions) {
    this.clones = opts.clones;
    this.gitlab = opts.gitlab;
    this.rootPath = opts.root ?? workRoot();
    this.retentionDays = opts.retentionDays ?? RESUME_RETENTION_DAYS;
    this.now = opts.now ?? ((): Date => new Date());
    this.logger = opts.logger;
    this.mutex = opts.mutex ?? this.clones.mutex;
  }

  async init(): Promise<void> {
    await checkGitVersion();
    await this.layout();
  }

  private async layout(): Promise<Layout> {
    if (this.layoutCache) return this.layoutCache;
    await fs.promises.mkdir(this.rootPath, { recursive: true, mode: 0o700 });
    const rootStat = await fs.promises.lstat(this.rootPath);
    if (rootStat.isSymbolicLink()) throw new UnsafeWorkPathError(`${this.rootPath} is a symlink`);
    const root = await fs.promises.realpath(this.rootPath);
    assertWorkPath(root);
    const result: Layout = { root, worktrees: path.join(root, 'worktrees'), scratch: path.join(root, 'scratch') };
    for (const dir of [result.worktrees, result.scratch]) {
      await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
      if ((await fs.promises.lstat(dir)).isSymbolicLink()) throw new UnsafeWorkPathError(`${dir} is a symlink`);
    }
    this.layoutCache = result;
    return result;
  }

  private checkHandle(handle: string): void {
    if (!HANDLE_RE.test(handle)) throw new InvalidHandleError(handle);
  }

  async prepareMrWorktree(
    handle: string,
    mr: MrTarget,
    opts: { expectedHeadSha?: string; signal?: AbortSignal } = {},
  ): Promise<WorktreeFolder> {
    this.checkHandle(handle);
    return this.mutex.run(`task:${handle}`, async () => {
      const layout = await this.layout();
      const detail = await mrDetail(this.gitlab, mr.project, mr.iid);
      if (opts.expectedHeadSha !== undefined && opts.expectedHeadSha !== detail.sha) {
        throw new MrHeadMovedError(opts.expectedHeadSha, detail.sha);
      }
      const target = detail.target_branch;
      if (target.startsWith('-')) throw new InvalidRefError(`Target branch ${JSON.stringify(target)} is not allowed`);
      await runGit(['check-ref-format', '--branch', target], { signal: opts.signal });

      const folder = path.join(layout.worktrees, handle);
      const taskRef = `${TASK_REF_PREFIX}${handle}`;
      return this.clones.withClone(
        mr.project,
        async (clone) => {
          await clone.fetch(
            [`+refs/merge-requests/${mr.iid}/head:${taskRef}`, `+refs/heads/${target}:refs/remotes/origin/${target}`],
            { signal: opts.signal },
          );
          const headSha = await clone.revParse(taskRef);
          if (headSha === null || headSha !== detail.sha) throw new MrHeadMovedError(detail.sha, headSha ?? 'missing');
          const targetSha = await clone.revParse(`refs/remotes/origin/${target}`);
          if (targetSha === null) throw new InvalidRefError(`Target branch ${target} was not fetched`);

          await clone.git(['worktree', 'prune']);
          const listing = await clone.git(['worktree', 'list', '--porcelain']);
          const registered = new Set(
            listing
              .split('\n')
              .filter((l) => l.startsWith('worktree '))
              .map((l) => l.slice('worktree '.length)),
          );
          const exists = await fs.promises.lstat(folder).then(
            () => true,
            () => false,
          );
          if (exists && registered.has(folder)) {
            const status = (await runGit(['-C', folder, 'status', '--porcelain'], { signal: opts.signal })).trim();
            if (status !== '') throw new WorktreeDirtyError(folder, status);
            await runGit(['-C', folder, 'checkout', '--detach', '--force', headSha], { signal: opts.signal });
          } else {
            if (exists) {
              this.assertInside(layout.worktrees, folder);
              await fs.promises.rm(folder, { recursive: true, force: true });
              await clone.git(['worktree', 'prune']);
            }
            await clone.git(['worktree', 'add', '--detach', folder, headSha], { signal: opts.signal });
          }
          return {
            kind: 'worktree' as const,
            handle,
            path: await fs.promises.realpath(folder),
            project: mr.project,
            iid: mr.iid,
            headSha,
            targetBranch: target,
            targetSha,
          };
        },
        opts.signal,
      );
    });
  }

  async prepareScratch(handle: string): Promise<ScratchFolder> {
    this.checkHandle(handle);
    return this.mutex.run(`task:${handle}`, async () => {
      const layout = await this.layout();
      const folder = path.join(layout.scratch, handle);
      const existing = await fs.promises.lstat(folder).catch(() => null);
      if (existing?.isSymbolicLink()) throw new UnsafeWorkPathError(`${folder} is a symlink`);
      await fs.promises.mkdir(folder, { recursive: true, mode: 0o700 });
      return { kind: 'scratch' as const, handle, path: await fs.promises.realpath(folder) };
    });
  }

  prepareFor(
    handle: string,
    mr: MrTarget | null,
    opts: { expectedHeadSha?: string; signal?: AbortSignal } = {},
  ): Promise<WorkFolder> {
    return mr === null ? this.prepareScratch(handle) : this.prepareMrWorktree(handle, mr, opts);
  }

  async exists(folder: string): Promise<boolean> {
    const layout = await this.layout();
    let real: string;
    try {
      real = await fs.promises.realpath(folder);
    } catch {
      return false;
    }
    if (!isInside(layout.root, real)) return false;
    return (await fs.promises.stat(real)).isDirectory();
  }

  lease(handle: string): Lease {
    this.checkHandle(handle);
    if (this.leases.has(handle)) throw new FolderInUseError(handle);
    this.leases.add(handle);
    let released = false;
    return {
      handle,
      release: (): void => {
        if (released) return;
        released = true;
        this.leases.delete(handle);
      },
    };
  }

  async remove(handle: string): Promise<boolean> {
    this.checkHandle(handle);
    return this.mutex.run(`task:${handle}`, async () => {
      if (this.leases.has(handle)) throw new FolderInUseError(handle);
      const layout = await this.layout();
      let removed = await this.removeWorktree(layout, handle);
      const scratch = path.join(layout.scratch, handle);
      if (await this.present(scratch)) {
        this.assertInside(layout.scratch, scratch);
        await fs.promises.rm(scratch, { recursive: true, force: true });
        removed = true;
      }
      return removed;
    });
  }

  private async present(p: string): Promise<boolean> {
    return fs.promises.lstat(p).then(
      () => true,
      () => false,
    );
  }

  private assertInside(parent: string, child: string): void {
    if (!isInside(parent, child)) throw new UnsafeWorkPathError(`${child} is outside ${parent}`);
  }

  private async cloneOfWorktree(folder: string): Promise<{ project: string; gitDir: string } | null> {
    let text: string;
    try {
      text = await fs.promises.readFile(path.join(folder, '.git'), 'utf8');
    } catch {
      return null;
    }
    const match = /^gitdir: (.+)$/m.exec(text);
    if (!match) return null;
    const adminDir = path.resolve(match[1] as string);
    if (path.basename(path.dirname(adminDir)) !== 'worktrees') return null;
    const gitDir = path.dirname(path.dirname(adminDir));
    let clonesRoot = this.clones.root;
    let realGitDir = gitDir;
    try {
      clonesRoot = await fs.promises.realpath(this.clones.root);
      realGitDir = await fs.promises.realpath(gitDir);
    } catch {
      return null;
    }
    if (!isInside(clonesRoot, realGitDir) || !realGitDir.endsWith('.git')) return null;
    return { project: path.relative(clonesRoot, realGitDir).slice(0, -'.git'.length), gitDir: realGitDir };
  }

  private async removeWorktree(layout: Layout, handle: string): Promise<boolean> {
    const folder = path.join(layout.worktrees, handle);
    const taskRef = `${TASK_REF_PREFIX}${handle}`;
    const there = await this.present(folder);
    const owner = there ? await this.cloneOfWorktree(folder) : null;
    let removed = there;
    if (owner) {
      await this.mutex.run(`clone:${owner.project}`, async () => {
        const listing = await runGit(['--git-dir', owner.gitDir, 'worktree', 'list', '--porcelain']);
        const registered = listing.split('\n').includes(`worktree ${folder}`);
        if (registered) {
          await runGit(['--git-dir', owner.gitDir, 'worktree', 'remove', '--force', '--force', folder]);
        }
        await runGit(['--git-dir', owner.gitDir, 'worktree', 'prune']);
        await runGit(['--git-dir', owner.gitDir, 'update-ref', '-d', taskRef]);
      });
    }
    if (await this.present(folder)) {
      this.assertInside(layout.worktrees, folder);
      await fs.promises.rm(folder, { recursive: true, force: true });
      removed = true;
    }
    return removed;
  }

  async sweep(lookup: TaskLookup): Promise<SweepReport> {
    const layout = await this.layout();
    const report: SweepReport = { removed: [], kept: [], failed: [] };
    const names = new Set<string>();
    for (const dir of [layout.worktrees, layout.scratch]) {
      for (const entry of await fs.promises.readdir(dir)) names.add(entry);
    }
    const retentionMs = this.retentionDays * DAY_MS;
    for (const name of [...names].sort()) {
      if (!HANDLE_RE.test(name)) {
        report.kept.push(name);
        report.failed.push({ name, error: 'not a Friday task folder' });
        continue;
      }
      if (this.leases.has(name)) {
        report.kept.push(name);
        continue;
      }
      const task = lookup(name);
      if (task !== undefined) {
        const keep = task.closedAt === null || this.now().getTime() - Date.parse(task.closedAt) <= retentionMs;
        if (keep) {
          report.kept.push(name);
          continue;
        }
      }
      try {
        await this.warnIfEdited(layout, name);
        await this.remove(name);
        report.removed.push(name);
      } catch (err) {
        this.logger?.error('could not remove a work folder', { folder: name, error: errorText(err) });
        report.failed.push({ name, error: errorText(err) });
      }
    }
    await this.pruneClones(layout, report);
    return report;
  }

  private async warnIfEdited(layout: Layout, handle: string): Promise<void> {
    const folder = path.join(layout.worktrees, handle);
    if (!(await this.present(folder))) return;
    let status: string;
    try {
      status = (await runGit(['-C', folder, 'status', '--porcelain'])).trim();
    } catch (err) {
      this.logger?.warn('could not read the status of a folder being removed', {
        folder: handle,
        error: errorText(err),
      });
      return;
    }
    if (status !== '') this.logger?.warn('removing a review folder with local changes', { folder: handle, status });
  }

  private async pruneClones(layout: Layout, report: SweepReport): Promise<void> {
    for (const project of this.clones.projects()) {
      try {
        await this.clones.withClone(project, async (clone) => {
          await clone.git(['worktree', 'prune']);
          const refs = (await clone.git(['for-each-ref', '--format=%(refname)', TASK_REF_PREFIX])).split('\n');
          for (const ref of refs) {
            if (!ref.startsWith(TASK_REF_PREFIX)) continue;
            const handle = ref.slice(TASK_REF_PREFIX.length);
            if (!HANDLE_RE.test(handle)) continue;
            if (await this.present(path.join(layout.worktrees, handle))) continue;
            await clone.git(['update-ref', '-d', ref]);
          }
        });
      } catch (err) {
        this.logger?.error('could not prune a clone', { project, error: errorText(err) });
        report.failed.push({ name: project, error: errorText(err) });
      }
    }
  }
}
