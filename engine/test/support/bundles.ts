import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runGit } from '../../src/workspace/git.js';
import type { Remote } from './git-fixtures.js';

export interface WorkClone {
  dir: string;
  git(args: readonly string[]): Promise<string>;
  commit(files: Record<string, string>): Promise<string>;
}

export async function makeWorkClone(remote: Remote, branch: string): Promise<WorkClone> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-work-'));
  const git = (args: readonly string[]): Promise<string> =>
    runGit(['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
      config: { 'protocol.file.allow': 'always' },
    });
  await runGit(['clone', '--quiet', remote.url(''), dir], { config: { 'protocol.file.allow': 'always' } });
  await git(['checkout', '--quiet', branch]);
  return {
    dir,
    git,
    async commit(files) {
      for (const [name, text] of Object.entries(files)) {
        const full = path.join(dir, name);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, text);
      }
      await git(['add', '--all']);
      await git(['commit', '--quiet', '-m', 'agent change']);
      return (await git(['rev-parse', 'HEAD'])).trim();
    },
  };
}

export async function makeBundle(
  clone: WorkClone,
  branch: string,
  target: string,
): Promise<{ file: string; tip: string }> {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-bundle-')), 'handback.bundle');
  await clone.git(['bundle', 'create', file, branch, '--not', `origin/${target}`, `origin/${branch}`]);
  return { file, tip: (await clone.git(['rev-parse', branch])).trim() };
}
