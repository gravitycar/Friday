import fs from 'node:fs';
import path from 'node:path';
import { gitHttpAuthEnv } from '../credentials/git-auth.js';
import type { TokenStore } from '../credentials/tokens.js';
import { CommandFailedError } from '../exec.js';
import type { Logger } from '../log.js';
import { ensureDir, workRoot } from '../paths.js';
import { repoFor, type EngineSettingsFile } from '../settings/engine-settings.js';
import { CloneMismatchError, InvalidRefError, UnsafeRemoteError, UnsafeWorkPathError } from './errors.js';
import { assertWorkPath, CLONE_CONFIG, runGit, type GitRunOptions } from './git.js';
import { KeyedMutex } from './mutex.js';

const REFSPEC_RE =
  /^\+?[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*:refs\/(friday|remotes\/origin)\/[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*$/;
const SHA_RE = /^[0-9a-f]{40,64}$/;
const CLONE_TIMEOUT_MS = 30 * 60 * 1000;

export interface CloneManagerOptions {
  settings: () => EngineSettingsFile;
  tokens: TokenStore;
  root?: string;
  remoteUrl?: (project: string) => string;
  logger?: Logger;
  mutex?: KeyedMutex;
}

export interface CloneGitOptions extends Omit<GitRunOptions, 'env'> {
  auth?: boolean;
}

export interface CloneHandle {
  readonly project: string;
  readonly gitDir: string;
  git(args: readonly string[], opts?: CloneGitOptions): Promise<string>;
  fetch(refspecs: readonly string[], opts?: { signal?: AbortSignal }): Promise<void>;
  revParse(ref: string): Promise<string | null>;
  hasCommit(sha: string): Promise<boolean>;
}

interface RemoteInfo {
  url: string;
  scheme: 'https' | 'file';
  origin: string;
}

function isMissingRef(err: unknown): boolean {
  return err instanceof CommandFailedError && err.result.code === 1 && !err.result.timedOut && !err.result.aborted;
}

export class CloneManager {
  readonly root: string;
  readonly mutex: KeyedMutex;
  private readonly settings: () => EngineSettingsFile;
  private readonly tokens: TokenStore;
  private readonly remoteUrlFor: (project: string) => string;
  private readonly logger: Logger | undefined;

  constructor(opts: CloneManagerOptions) {
    this.settings = opts.settings;
    this.tokens = opts.tokens;
    this.root = opts.root ?? path.join(workRoot(), 'clones');
    this.remoteUrlFor = opts.remoteUrl ?? ((project) => `https://gitlab.com/${project}.git`);
    this.logger = opts.logger;
    this.mutex = opts.mutex ?? new KeyedMutex();
  }

  clonePath(project: string): string {
    repoFor(this.settings(), project);
    for (const segment of project.split('/')) {
      if (segment === '.' || segment === '..' || segment === '') {
        throw new UnsafeWorkPathError(`Project "${project}" has an unsafe path segment`);
      }
    }
    const full = path.join(this.root, `${project}.git`);
    assertWorkPath(full);
    const rel = path.relative(this.root, full);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new UnsafeWorkPathError(`Clone path ${full} is outside ${this.root}`);
    }
    return full;
  }

  projects(): string[] {
    const found: string[] = [];
    for (const repo of this.settings().repos) {
      try {
        if (fs.existsSync(this.clonePath(repo.project))) found.push(repo.project);
      } catch (err) {
        this.logger?.warn('clone path refused', { project: repo.project, error: String(err) });
      }
    }
    return found;
  }

  ensureClone(project: string, signal?: AbortSignal): Promise<string> {
    return this.mutex.run(`clone:${project}`, () => this.ensureCloneLocked(project, signal));
  }

  withClone<T>(project: string, fn: (c: CloneHandle) => Promise<T>, signal?: AbortSignal): Promise<T> {
    return this.mutex.run(`clone:${project}`, async () => {
      const gitDir = await this.ensureCloneLocked(project, signal);
      return fn(this.handle(project, gitDir));
    });
  }

  private remoteInfo(project: string): RemoteInfo {
    const url = this.remoteUrlFor(project);
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new UnsafeRemoteError(`Remote for ${project} is not a valid URL`);
    }
    if (parsed.protocol === 'https:') {
      if (parsed.username !== '' || parsed.password !== '') {
        throw new UnsafeRemoteError(`Remote for ${project} must not carry user info`);
      }
      return { url, scheme: 'https', origin: parsed.origin };
    }
    if (parsed.protocol === 'file:') return { url, scheme: 'file', origin: parsed.origin };
    throw new UnsafeRemoteError(`Remote for ${project} uses ${parsed.protocol}; only https is allowed`);
  }

  private async lstatOrNull(p: string): Promise<fs.Stats | null> {
    try {
      return await fs.promises.lstat(p);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  private async assertNotSymlink(p: string): Promise<boolean> {
    const stat = await this.lstatOrNull(p);
    if (stat?.isSymbolicLink()) throw new UnsafeWorkPathError(`${p} is a symlink`);
    return stat !== null;
  }

  private async ensureCloneLocked(project: string, signal?: AbortSignal): Promise<string> {
    const target = this.clonePath(project);
    const remote = this.remoteInfo(project);
    ensureDir(this.root);
    await this.assertNotSymlink(this.root);
    const segments = path.relative(this.root, path.dirname(target)).split(path.sep).filter(Boolean);
    let walked = this.root;
    for (const segment of segments) {
      walked = path.join(walked, segment);
      await this.assertNotSymlink(walked);
    }
    ensureDir(path.dirname(target));
    const extra: Record<string, string> = remote.scheme === 'file' ? { 'protocol.file.allow': 'always' } : {};

    if (await this.assertNotSymlink(target)) {
      const bare = (await runGit(['--git-dir', target, 'rev-parse', '--is-bare-repository'], { signal })).trim();
      if (bare !== 'true') throw new CloneMismatchError(target, 'it is not a bare repository');
      const origin = (await runGit(['--git-dir', target, 'config', '--get', 'remote.origin.url'], { signal })).trim();
      if (origin !== remote.url) throw new CloneMismatchError(target, `its origin is ${origin}, not ${remote.url}`);
      for (const [k, v] of Object.entries(CLONE_CONFIG)) {
        await runGit(['--git-dir', target, 'config', k, v], { signal });
      }
      return fs.promises.realpath(target);
    }

    const parent = path.dirname(target);
    const stem = `${path.basename(target)}.partial-`;
    for (const entry of await fs.promises.readdir(parent)) {
      if (entry.startsWith(stem)) await fs.promises.rm(path.join(parent, entry), { recursive: true, force: true });
    }
    const partial = path.join(parent, `${stem}${Math.random().toString(16).slice(2, 10).padEnd(8, '0')}`);
    try {
      await this.runAuthed(
        remote,
        [
          'clone',
          '--bare',
          '--no-tags',
          ...Object.entries(CLONE_CONFIG).flatMap(([k, v]) => ['--config', `${k}=${v}`]),
          remote.url,
          partial,
        ],
        { config: extra, timeoutMs: CLONE_TIMEOUT_MS, signal },
        true,
      );
      await fs.promises.rename(partial, target);
    } catch (err) {
      await fs.promises.rm(partial, { recursive: true, force: true });
      throw err;
    }
    this.logger?.info('clone created', { project, path: target });
    return fs.promises.realpath(target);
  }

  private async runAuthed(
    remote: RemoteInfo,
    args: readonly string[],
    opts: GitRunOptions,
    auth: boolean,
  ): Promise<string> {
    const env = auth && remote.scheme === 'https' ? await gitHttpAuthEnv(this.tokens, `${remote.origin}/`) : {};
    return runGit(args, { ...opts, env });
  }

  private handle(project: string, gitDir: string): CloneHandle {
    const remote = this.remoteInfo(project);
    const extra: Record<string, string> = remote.scheme === 'file' ? { 'protocol.file.allow': 'always' } : {};
    const git = (args: readonly string[], opts: CloneGitOptions = {}): Promise<string> =>
      this.runAuthed(
        remote,
        [`--git-dir=${gitDir}`, ...args],
        { config: { ...extra, ...opts.config }, timeoutMs: opts.timeoutMs, signal: opts.signal },
        opts.auth === true,
      );
    return {
      project,
      gitDir,
      git,
      fetch: async (refspecs, opts) => {
        for (const spec of refspecs) {
          if (
            !REFSPEC_RE.test(spec) ||
            spec.includes('..') ||
            spec.includes('*') ||
            spec.replace(/^\+/, '').startsWith('-')
          ) {
            throw new InvalidRefError(`Refspec ${JSON.stringify(spec)} is not allowed`);
          }
        }
        await git(['fetch', '--no-tags', '--no-write-fetch-head', 'origin', ...refspecs], {
          auth: true,
          signal: opts?.signal,
        });
      },
      revParse: async (ref) => {
        if (ref.startsWith('-') || ref.includes('..'))
          throw new InvalidRefError(`Ref ${JSON.stringify(ref)} is not allowed`);
        try {
          return (await git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).trim();
        } catch (err) {
          if (isMissingRef(err)) return null;
          throw err;
        }
      },
      hasCommit: async (sha) => {
        if (!SHA_RE.test(sha)) throw new InvalidRefError(`${JSON.stringify(sha)} is not a commit id`);
        try {
          await git(['rev-parse', '--verify', '--quiet', `${sha}^{commit}`]);
          return true;
        } catch (err) {
          if (isMissingRef(err)) return false;
          throw err;
        }
      },
    };
  }
}
