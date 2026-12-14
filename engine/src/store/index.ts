import { createLogger } from '../log.js';
import type { Logger } from '../log.js';
import { dbPath } from '../paths.js';
import { openDatabase } from './db.js';
import { ActionLog, EngineStateStore, HandledMarkers } from './records.js';
import { RunLog } from './runs.js';
import { TaskStore } from './tasks.js';

export interface StoreOptions {
  file?: string;
  now?: () => Date;
  log?: Logger;
}

export interface Store {
  tasks: TaskStore;
  runs: RunLog;
  actions: ActionLog;
  handled: HandledMarkers;
  engine: EngineStateStore;
  transaction<T>(fn: () => T): T;
  close(): void;
}

export function openStore(opts: StoreOptions = {}): Store {
  const now = opts.now ?? (() => new Date());
  const log = opts.log ?? createLogger({ name: 'store' });
  const db = openDatabase(opts.file ?? dbPath());
  return {
    tasks: new TaskStore(db, now, log),
    runs: new RunLog(db, now),
    actions: new ActionLog(db, now),
    handled: new HandledMarkers(db, now),
    engine: new EngineStateStore(db, now),
    transaction: (fn) => db.transaction(fn)(),
    close: () => {
      db.close();
    },
  };
}

export * from './types.js';
export * from './errors.js';
export { taskName, shortRef, JOB_LABELS, LIMITS } from './naming.js';
export { TaskStore } from './tasks.js';
export { RunLog } from './runs.js';
export { ActionLog, HandledMarkers, EngineStateStore } from './records.js';
