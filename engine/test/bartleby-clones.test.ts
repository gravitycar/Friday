import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { BartlebyCloneKeeper, CLONE_SWEEP_MS } from '../src/bartleby/clones.js';
import type { BartlebyHost } from '../src/bartleby/host.js';
import { createLogger } from '../src/log.js';
import { RESUME_RETENTION_DAYS } from '../src/workspace/work-folders.js';
import { FakeBartlebyRemote } from './support/fake-bartleby.js';
import { FakeClock } from './support/fake-clock.js';
import { testStore } from './support/store.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(() => {
  restoreRoot();
});

const DAY = 24 * 60 * 60_000;
const NOW = '2026-12-14T16:00:00.000Z';

const folder = (handle: string): string => `/srv/quickwin/work/${handle}`;

function setup(o: { active?: string[]; sessions?: string[]; reachable?: boolean; busy?: boolean } = {}) {
  const now = new Date(NOW).getTime();
  const { store, clock } = testStore({ start: new Date(now - 8 * DAY).toISOString() });
  const logs: string[] = [];
  const mk = (ref: string) => store.tasks.create({ job: 'ad-hoc', ref, subject: ref, created_by: 'mike', prompt: 'x' });
  const old = mk('old-1');
  store.tasks.cancel(old.handle);
  clock.advance(6 * DAY);
  const recent = mk('recent-1');
  store.tasks.cancel(recent.handle);
  clock.advance(2 * DAY);
  const open = mk('open-1');
  const handles = [old.handle, recent.handle, open.handle];
  for (const h of handles) store.handled.mark('ad-hoc', `bartleby-clone:${h}`, folder(h));
  const remote = new FakeBartlebyRemote({ clones: [...handles, 'tk_orphan'], sessions: o.sessions });
  const host = {
    busy: () => o.busy ?? false,
    reachable: () => Promise.resolve(o.reachable ?? true),
    activeHandles: () => o.active ?? [],
  } as unknown as BartlebyHost;
  const keeper = new BartlebyCloneKeeper({
    remote,
    host,
    store,
    clock: new FakeClock(NOW),
    log: createLogger({ name: 'test', sink: (l) => logs.push(l) }),
  });
  const marker = (h: string): string | null | undefined => store.handled.get('ad-hoc', `bartleby-clone:${h}`)?.value;
  return { store, remote, keeper, logs, old, recent, open, marker };
}

describe('BartlebyCloneKeeper retention', () => {
  it('keeps the retention window at seven days and sweeps hourly', () => {
    assert.equal(RESUME_RETENTION_DAYS, 7);
    assert.equal(CLONE_SWEEP_MS, 60 * 60_000);
  });

  it('removes only clones of tasks closed past the window and clones without a task', async () => {
    const s = setup();
    await s.keeper.sweep();
    assert.deepEqual([...s.remote.removedClones].sort(), [s.old.handle, 'tk_orphan'].sort());
    assert.equal(s.marker(s.old.handle), null);
    assert.equal(s.marker(s.recent.handle), folder(s.recent.handle));
    assert.equal(s.marker(s.open.handle), folder(s.open.handle));
  });

  it('keeps an old clone whose handle is active', async () => {
    const t = setup();
    const keeper = new BartlebyCloneKeeper({
      remote: t.remote,
      host: {
        busy: () => false,
        reachable: () => Promise.resolve(true),
        activeHandles: () => [t.old.handle],
      } as unknown as BartlebyHost,
      store: t.store,
      clock: new FakeClock(NOW),
      log: createLogger({ name: 'test', sink: () => undefined }),
    });
    await keeper.sweep();
    assert.deepEqual(t.remote.removedClones, ['tk_orphan']);
    assert.equal(t.marker(t.old.handle), folder(t.old.handle));
  });

  it('keeps an old clone with an open Resume session', async () => {
    const t = setup();
    t.remote.opts.sessions = [t.old.handle];
    await t.keeper.sweep();
    assert.deepEqual(t.remote.removedClones, ['tk_orphan']);
    assert.equal(t.marker(t.old.handle), folder(t.old.handle));
  });

  it('does nothing while Bartleby is unreachable', async () => {
    const t = setup({ reachable: false });
    await t.keeper.sweep();
    assert.ok(!t.remote.calls.includes('listClones'));
    assert.deepEqual(t.remote.removedClones, []);
  });

  it('skips its pass while a Bartleby run holds the host', async () => {
    const t = setup({ busy: true });
    await t.keeper.sweep();
    assert.deepEqual(t.remote.calls, []);
    assert.deepEqual(t.remote.removedClones, []);
  });

  it('clears the marker of a clone that is no longer on Bartleby', async () => {
    const t = setup();
    t.remote.opts.clones = [];
    await t.keeper.sweep();
    for (const h of [t.old.handle, t.recent.handle, t.open.handle]) assert.equal(t.marker(h), null);
  });

  it('keeps going when one removal fails', async () => {
    const t = setup();
    const removed: string[] = [];
    t.remote.removeClone = (h: string): Promise<void> => {
      if (h === t.old.handle) return Promise.reject(new Error('busy'));
      removed.push(h);
      return Promise.resolve();
    };
    await t.keeper.sweep();
    assert.deepEqual(removed, ['tk_orphan']);
    assert.equal(t.marker(t.old.handle), folder(t.old.handle));
    assert.ok(t.logs.some((l) => l.includes('could not remove a Bartleby clone')));
  });

  it('never throws when the sweep itself fails', async () => {
    const t = setup();
    t.remote.listClones = (): Promise<string[]> => Promise.reject(new Error('ssh down'));
    await t.keeper.sweep();
    assert.ok(t.logs.some((l) => l.includes('the Bartleby clone sweep failed')));
  });
});

describe('BartlebyCloneKeeper folderExists', () => {
  it('is true while the marker names the folder and false after the clone is removed', async () => {
    const t = setup();
    assert.equal(await t.keeper.folderExists(folder(t.old.handle)), true);
    await t.keeper.sweep();
    assert.equal(await t.keeper.folderExists(folder(t.old.handle)), false);
    assert.equal(await t.keeper.folderExists(folder(t.open.handle)), true);
  });

  it('is false for a folder outside the work folder or with a bad handle', async () => {
    const t = setup();
    for (const p of [
      `/tmp/${t.open.handle}`,
      '/srv/quickwin/work/../etc',
      '/srv/quickwin/work/notahandle',
      '/srv/quickwin/work/',
      `/srv/quickwin/runs/${t.open.handle}`,
      `${folder(t.open.handle)}/sub`,
    ]) {
      assert.equal(await t.keeper.folderExists(p), false, p);
    }
  });

  it('is false for a handle with no task or a marker that names another folder', async () => {
    const t = setup();
    assert.equal(await t.keeper.folderExists(folder('tk_unknown')), false);
    t.store.handled.mark('ad-hoc', `bartleby-clone:${t.open.handle}`, folder('tk_other'));
    assert.equal(await t.keeper.folderExists(folder(t.open.handle)), false);
  });
});
