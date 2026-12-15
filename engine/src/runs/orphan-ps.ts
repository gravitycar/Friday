import { runCommandOk } from '../exec.js';
import { parsePs, type OrphanDeps } from '../queue/orphans.js';

export function realOrphanDeps(): OrphanDeps {
  return {
    list: async () => parsePs(await runCommandOk('ps', ['-x', '-E', '-ww', '-o', 'pid=,pgid=,command='])),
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
