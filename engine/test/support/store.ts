import path from 'node:path';
import { createLogger } from '../../src/log.js';
import { openStore } from '../../src/store/index.js';
import type { Store, StoreOptions } from '../../src/store/index.js';
import { tempRoot } from './temp-root.js';

export interface TestClock {
  now: () => Date;
  advance: (ms: number) => void;
}

export function testStore(opts: { start?: string; file?: string } = {}): {
  store: Store;
  clock: TestClock;
  file: string;
  reopen: (o?: Partial<StoreOptions>) => Store;
} {
  let t = new Date(opts.start ?? '2026-12-14T16:00:00.000Z').getTime();
  const clock: TestClock = {
    now: () => {
      const d = new Date(t);
      t += 1;
      return d;
    },
    advance: (ms) => {
      t += ms;
    },
  };
  const file = opts.file ?? path.join(tempRoot(), 'store-test', 'friday.db');
  const log = createLogger({ name: 'test', sink: () => undefined });
  const store = openStore({ file, now: clock.now, log });
  return { store, clock, file, reopen: (o) => openStore({ file, now: clock.now, log, ...o }) };
}
