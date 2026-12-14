import os from 'node:os';
import path from 'node:path';
import { runCommandOk } from '../exec.js';
import { MAC_READER_DENIED_READS } from '../permissions/profiles.js';
import { GitTooOldError, UnsafeWorkPathError } from './errors.js';

export const MIN_GIT_VERSION: readonly [number, number] = [2, 32];
export const WORK_PATH_RE = /^\/[A-Za-z0-9_./@+-]+$/;
export const CLONE_CONFIG: Readonly<Record<string, string>> = {
  'core.hooksPath': '/dev/null',
  'core.symlinks': 'false',
  'core.fsmonitor': 'false',
  'core.attributesFile': '/dev/null',
  'core.excludesFile': '/dev/null',
  'submodule.recurse': 'false',
  'fetch.recurseSubmodules': 'false',
  'protocol.allow': 'never',
  'protocol.https.allow': 'always',
  'gc.autoDetach': 'false',
  'maintenance.auto': 'false',
  'advice.detachedHead': 'false',
};

export interface GitRunOptions {
  env?: Readonly<Record<string, string>>;
  config?: Readonly<Record<string, string>>;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export function engineGitEnv(): Record<string, string> {
  return {
    PATH: process.env['PATH'] ?? '/usr/bin:/bin',
    HOME: process.env['HOME'] ?? os.homedir(),
    TMPDIR: process.env['TMPDIR'] ?? os.tmpdir(),
    LANG: 'C',
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_LFS_SKIP_SMUDGE: '1',
  };
}

export function configArgs(extra?: Readonly<Record<string, string>>): string[] {
  return Object.entries({ ...CLONE_CONFIG, ...extra }).flatMap(([k, v]) => ['-c', `${k}=${v}`]);
}

export function runGit(args: readonly string[], opts: GitRunOptions = {}): Promise<string> {
  return runCommandOk('git', [...configArgs(opts.config), ...args], {
    env: { ...engineGitEnv(), ...opts.env },
    timeoutMs: opts.timeoutMs ?? 300_000,
    signal: opts.signal,
  });
}

export async function checkGitVersion(run: (args: readonly string[]) => Promise<string> = runGit): Promise<string> {
  const out = (await run(['--version'])).trim();
  const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(out);
  if (!match) throw new GitTooOldError(`(unreadable: ${out})`);
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const [wantMajor, wantMinor] = MIN_GIT_VERSION;
  if (major < wantMajor || (major === wantMajor && minor < wantMinor)) throw new GitTooOldError(match[0]);
  return match[0];
}

function overlaps(p: string, denied: string): boolean {
  const down = path.relative(denied, p);
  const up = path.relative(p, denied);
  const inside = down === '' || (!down.startsWith('..') && !path.isAbsolute(down));
  const parent = up === '' || (!up.startsWith('..') && !path.isAbsolute(up));
  return inside || parent;
}

export function assertWorkPath(p: string): void {
  if (!path.isAbsolute(p)) throw new UnsafeWorkPathError(`${p} must be an absolute path`);
  if (p !== path.normalize(p)) throw new UnsafeWorkPathError(`${p} must be normalized`);
  if (!WORK_PATH_RE.test(p)) throw new UnsafeWorkPathError(`${JSON.stringify(p)} must use plain path characters only`);
  const homes = [...new Set([os.homedir(), process.env['HOME']].filter((h): h is string => !!h))];
  for (const home of homes) {
    for (const entry of MAC_READER_DENIED_READS) {
      const full = path.join(home, entry.slice(2));
      if (overlaps(p, full)) throw new UnsafeWorkPathError(`${p} overlaps the denied path ${full}`);
    }
  }
}
