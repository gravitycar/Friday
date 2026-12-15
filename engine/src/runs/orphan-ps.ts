import { runCommandOk } from '../exec.js';
import { parsePs, type OrphanDeps, type ProcInfo } from '../queue/orphans.js';

export const PS_TIMEOUT_MS = 5000;

export interface OrphanPsOptions {
  psBin?: string;
  timeoutMs?: number;
}

export function mergeArgs(withEnv: readonly ProcInfo[], plain: readonly ProcInfo[]): ProcInfo[] {
  const args = new Map(plain.map((p) => [p.pid, p.command]));
  return withEnv.map((p) => {
    const own = args.get(p.pid);
    return { ...p, args: own !== undefined && p.command.startsWith(own) ? own : p.command };
  });
}

export function realOrphanDeps(o: OrphanPsOptions = {}): OrphanDeps {
  const ps = o.psBin ?? 'ps';
  const timeoutMs = o.timeoutMs ?? PS_TIMEOUT_MS;
  return {
    list: async () => {
      const [withEnv, plain] = await Promise.all([
        runCommandOk(ps, ['-x', '-E', '-ww', '-o', 'pid=,pgid=,command='], { timeoutMs }),
        runCommandOk(ps, ['-x', '-ww', '-o', 'pid=,pgid=,command='], { timeoutMs }),
      ]);
      return mergeArgs(parsePs(withEnv), parsePs(plain));
    },
    kill: (target, signal) => {
      try {
        process.kill(target, signal);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code !== 'ESRCH' && code !== 'EPERM') throw e;
      }
    },
    sleep: (ms) =>
      new Promise((resolve) => {
        setTimeout(resolve, ms);
      }),
  };
}
