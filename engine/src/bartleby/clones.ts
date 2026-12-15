import type { Logger } from '../log.js';
import type { Clock } from '../scheduler/types.js';
import type { Store } from '../store/index.js';
import { RESUME_RETENTION_DAYS } from '../workspace/work-folders.js';
import type { BartlebyHost } from './host.js';
import { BARTLEBY_LAYOUT } from './layout.js';
import { HANDLE_RE } from './protocol.js';
import type { BartlebyRemoteApi } from './remote.js';

export const CLONE_SWEEP_MS = 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const MARKER_PREFIX = 'bartleby-clone:';

function markerKey(handle: string): string {
  return `${MARKER_PREFIX}${handle}`;
}

export interface BartlebyCloneKeeperDeps {
  remote: BartlebyRemoteApi;
  host: BartlebyHost;
  store: Store;
  clock: Clock;
  log: Logger;
}

export class BartlebyCloneKeeper {
  constructor(private readonly d: BartlebyCloneKeeperDeps) {}

  async sweep(): Promise<void> {
    const { remote, host, store, clock, log } = this.d;
    try {
      if (host.busy() || !(await host.reachable())) return;
      const listed = await remote.listClones();
      const sessions = new Set(await remote.resumeSessions());
      const active = new Set(host.activeHandles());
      const cutoff = clock.now().getTime() - RESUME_RETENTION_DAYS * DAY_MS;
      for (const handle of listed) {
        if (active.has(handle) || sessions.has(handle)) continue;
        const task = store.tasks.find(handle);
        const expired = task === undefined || (task.closed_at !== null && new Date(task.closed_at).getTime() < cutoff);
        if (!expired) continue;
        try {
          await remote.removeClone(handle);
          if (task !== undefined) store.handled.mark(task.job, markerKey(handle), null);
          log.info('removed an old Bartleby clone', { handle });
        } catch (e) {
          log.warn('could not remove a Bartleby clone', { handle, error: String(e) });
        }
      }
      const present = new Set(listed);
      for (const m of store.handled.withPrefix(MARKER_PREFIX)) {
        if (m.value !== null && !present.has(m.key.slice(MARKER_PREFIX.length))) store.handled.mark(m.job, m.key, null);
      }
    } catch (e) {
      log.warn('the Bartleby clone sweep failed', { error: String(e) });
    }
  }

  folderExists(folder: string): Promise<boolean> {
    const prefix = `${BARTLEBY_LAYOUT.work}/`;
    if (!folder.startsWith(prefix)) return Promise.resolve(false);
    const handle = folder.slice(prefix.length);
    if (!HANDLE_RE.test(handle)) return Promise.resolve(false);
    const task = this.d.store.tasks.find(handle);
    if (task === undefined) return Promise.resolve(false);
    return Promise.resolve(this.d.store.handled.get(task.job, markerKey(handle))?.value === folder);
  }
}
