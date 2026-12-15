import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { BartlebyHost, READY_TTL_MS } from '../src/bartleby/host.js';
import { createLogger } from '../src/log.js';
import type { BartlebyRunLauncher } from '../src/bartleby/launcher.js';
import type { HostRunRequest } from '../src/queue/types.js';
import type { RunReport } from '../src/runs/launcher.js';
import { FakeBartlebyRemote } from './support/fake-bartleby.js';
import { queueRig, settle } from './support/queue-rig.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

describe('run queue with the Bartleby host while a run is being prepared', () => {
  it('holds the second Bartleby task and still starts a Mac task promptly', async () => {
    const rig = await queueRig({ macLimit: 2 });
    const remote = new FakeBartlebyRemote();
    const started: HostRunRequest[] = [];
    const releases: (() => void)[] = [];
    const launcher = {
      run: (req: HostRunRequest): Promise<RunReport | null> => {
        started.push(req);
        return new Promise((resolve) => {
          releases.push(() => resolve(null));
        });
      },
    } as unknown as BartlebyRunLauncher;
    const host = new BartlebyHost({
      launcher,
      remote,
      store: rig.store,
      clock: rig.clock,
      log: createLogger({ name: 'test', sink: () => undefined }),
    });
    const { queue } = rig.build(rig.store, { mac: rig.mac, bartleby: host });

    const first = rig.adHoc(1, { run_host: 'bartleby' });
    await queue.pump();
    await settle();
    assert.equal(started.length, 1);
    assert.equal(started[0]?.task.handle, first.handle);

    await rig.clock.advance(READY_TTL_MS + 1);
    remote.resumeSessions = () => new Promise<string[]>(() => undefined);
    const pingsBefore = remote.calls.filter((c) => c === 'ping').length;

    const second = rig.adHoc(2, { run_host: 'bartleby' });
    const macTask = rig.reviews(1);
    const pass = await Promise.race([
      queue.pump().then(() => 'done'),
      new Promise<string>((r) => setTimeout(() => r('stalled'), 1000)),
    ]);
    await settle();

    assert.equal(pass, 'done');
    assert.equal(started.length, 1);
    assert.equal(rig.store.tasks.get(second.handle).status, 'new');
    assert.equal(rig.mac.requests.length, 1);
    assert.equal(rig.mac.requests[0]?.task.handle, macTask.handle);
    assert.equal(remote.calls.filter((c) => c === 'ping').length, pingsBefore);

    releases[0]?.();
    await settle();
    rig.store.tasks.close(first.handle, 'done-auto');
    rig.mac.finish(macTask.handle, rig.mac.report('reported'));
    await settle();
  });
});
