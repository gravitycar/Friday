import fs from 'node:fs/promises';
import path from 'node:path';
import { runCommandOk } from '../../src/exec.js';
import { defaultRepoRoot } from './config.js';

export interface SnapshotSource {
  files(): Promise<ReadonlyMap<string, string>>;
  assertClean(): Promise<void>;
}

const PROJECT_DIR = 'test-project';

export class DirtySnapshotError extends Error {}

export function repoSnapshot(repoRoot: string = defaultRepoRoot()): SnapshotSource {
  return {
    async files() {
      const out = await runCommandOk('git', ['-C', repoRoot, 'ls-files', '-z', '--', PROJECT_DIR]);
      const map = new Map<string, string>();
      for (const rel of out.split('\0').filter((p) => p !== '')) {
        map.set(path.posix.relative(PROJECT_DIR, rel), await fs.readFile(path.join(repoRoot, rel), 'utf8'));
      }
      return map;
    },
    async assertClean() {
      const out = await runCommandOk('git', ['-C', repoRoot, 'status', '--porcelain', '--', PROJECT_DIR]);
      if (out.trim() !== '') {
        throw new DirtySnapshotError(`test-project/ has uncommitted changes:\n${out.trim()}`);
      }
    },
  };
}

const SKIPPED_DIRS = new Set(['node_modules', 'coverage', '.git']);

async function walk(root: string, rel: string, into: Map<string, string>): Promise<void> {
  for (const entry of await fs.readdir(path.join(root, rel), { withFileTypes: true })) {
    const next = rel === '' ? entry.name : `${rel}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) await walk(root, next, into);
    } else if (entry.isFile()) {
      into.set(next, await fs.readFile(path.join(root, next), 'utf8'));
    }
  }
}

export function directorySnapshot(dir: string): SnapshotSource {
  return {
    async files() {
      const map = new Map<string, string>();
      await walk(dir, '', map);
      return map;
    },
    assertClean: () => Promise.resolve(),
  };
}

export function replaceOnce(text: string, from: string, to: string, where: string): string {
  const first = text.indexOf(from);
  if (first === -1 || text.indexOf(from, first + 1) !== -1) {
    const found = first === -1 ? 'none' : 'more than one';
    throw new Error(`${where}: expected exactly one occurrence but found ${found}: ${from}`);
  }
  return text.slice(0, first) + to + text.slice(first + from.length);
}

export function lineOf(text: string, anchor: string, where: string): number {
  const hits = text
    .split('\n')
    .map((line, i) => (line.includes(anchor) ? i + 1 : 0))
    .filter((n) => n > 0);
  if (hits.length !== 1) {
    throw new Error(`${where}: expected exactly one line containing "${anchor}" but found ${hits.length}`);
  }
  return hits[0] as number;
}
