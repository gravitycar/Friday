import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Logger } from '../log.js';
import type { MacRunLauncher, RunReport } from '../runs/launcher.js';
import type { JobRunHooks } from './job-hooks.js';
import type { HostLauncher, HostRunRequest } from './types.js';

export interface MacHostDeps {
  launcher: MacRunLauncher | null;
  problem: () => string | null;
  hooks?: JobRunHooks;
  log?: Logger;
}

export class MacHost implements HostLauncher {
  readonly host = 'mac' as const;

  constructor(private readonly deps: MacHostDeps) {}

  ready(): Promise<string | null> {
    const problem = this.deps.problem();
    if (problem !== null) return Promise.resolve(problem);
    return Promise.resolve(this.deps.launcher === null ? 'Mac runs are not set up.' : null);
  }

  async run(req: HostRunRequest): Promise<RunReport | null> {
    const launcher = this.deps.launcher;
    if (launcher === null) throw new Error('Mac runs are not set up.');
    const hook = this.deps.hooks?.[req.job.key];
    const prepared = hook?.prepare ? await hook.prepare(req) : null;
    try {
      const report = await launcher.run({
        task: req.task,
        job: req.job,
        isRetry: req.isRetry,
        signal: req.signal,
        ...(prepared === null ? {} : { extras: prepared.extras }),
      });
      if (report !== null && hook?.after) {
        try {
          await hook.after(req, report);
        } catch (err) {
          this.deps.log?.error('job run hook failed', { task: req.task.name, error: String(err) });
        }
      }
      return report;
    } finally {
      await prepared?.dispose();
    }
  }
}

function isExecutable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

export function resolveClaudeBin(pathEnv: string | undefined = process.env['PATH']): string | null {
  for (const dir of (pathEnv ?? '').split(path.delimiter)) {
    if (dir === '' || !path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, 'claude');
    if (isExecutable(candidate)) return candidate;
  }
  const local = path.join(os.homedir(), '.local', 'bin', 'claude');
  return isExecutable(local) ? local : null;
}
