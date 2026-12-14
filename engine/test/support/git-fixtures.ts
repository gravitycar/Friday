import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runGit } from '../../src/workspace/git.js';

export interface Remote {
  dir: string;
  url(project: string): string;
  commit(files: Record<string, string>, opts?: { branch?: string; symlinks?: Record<string, string> }): Promise<string>;
  setMrHead(iid: number, sha: string): Promise<void>;
}

export async function makeRemote(): Promise<Remote> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-remote-'));
  const git = (args: readonly string[]): Promise<string> =>
    runGit(['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
      config: { 'protocol.file.allow': 'always' },
    });
  await git(['init', '--quiet', '--initial-branch=master']);
  await git(['config', 'core.symlinks', 'true']);
  return {
    dir,
    url: () => `file://${dir}`,
    async commit(files, opts = {}) {
      const branch = opts.branch ?? 'master';
      const current = (await git(['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => '')).trim();
      if (current !== branch) {
        const exists = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).then(
          () => true,
          () => false,
        );
        if (exists) await git(['checkout', '--quiet', branch]);
        else if (current === '' || current === 'HEAD') await git(['checkout', '--quiet', '-b', branch]);
        else await git(['checkout', '--quiet', '-b', branch]);
      }
      for (const [name, text] of Object.entries(files)) {
        const full = path.join(dir, name);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, text);
      }
      for (const [name, target] of Object.entries(opts.symlinks ?? {})) {
        const full = path.join(dir, name);
        fs.rmSync(full, { force: true });
        fs.symlinkSync(target, full);
      }
      await git(['add', '--all']);
      await git(['commit', '--quiet', '--allow-empty', '-m', 'commit']);
      return (await git(['rev-parse', 'HEAD'])).trim();
    },
    async setMrHead(iid, sha) {
      await git(['update-ref', `refs/merge-requests/${iid}/head`, sha]);
    },
  };
}
