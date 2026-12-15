import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { startProcess } from '../src/exec.js';
import {
  fakeClaude,
  fakeClaudePids,
  fixtureLines,
  isAlive,
  reapFakeClaudes,
  waitForFile,
} from './support/fake-claude.js';
import { makeRunRig } from './support/run-rig.js';
import { restoreRoot } from './support/temp-root.js';
import { afterEach } from 'node:test';

afterEach(restoreRoot);

async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 100 && isAlive(pid); i++) await new Promise((r) => setTimeout(r, 50));
  return !isAlive(pid);
}

describe('fake claude cleanup', { timeout: 60_000 }, () => {
  it('kills the fake claude and the process it spawned when a run is aborted', async () => {
    const rig = await makeRunRig();
    const hold = path.join(path.dirname(rig.dump), 'never');
    const ac = new AbortController();
    const pending = rig
      .launcher({ lines: fixtureLines('success'), holdUntil: hold, grandchild: true })
      .run({ task: rig.task, job: rig.job, signal: ac.signal });
    await waitForFile(path.join(rig.dump, 'grandchild'));
    const pids = fakeClaudePids(rig.dump);
    assert.ok(pids.claude !== undefined && pids.grandchild !== undefined);
    assert.ok(isAlive(pids.claude) && isAlive(pids.grandchild));
    ac.abort('stop');
    await pending;
    assert.ok(await gone(pids.claude), 'the fake claude is still running');
    assert.ok(await gone(pids.grandchild), 'the process the fake claude spawned is still running');
  });

  it('leaves no fake claude behind when a run times out', async () => {
    const rig = await makeRunRig();
    const hold = path.join(path.dirname(rig.dump), 'never');
    const run = rig
      .launcher({ lines: fixtureLines('success'), holdUntil: hold, grandchild: true }, { timeoutMs: 6000 })
      .run({ task: rig.task, job: rig.job });
    await waitForFile(path.join(rig.dump, 'grandchild'));
    const pids = fakeClaudePids(rig.dump);
    assert.ok(pids.claude !== undefined && pids.grandchild !== undefined);
    await run;
    assert.ok(await gone(pids.claude), 'the fake claude is still running');
    assert.ok(await gone(pids.grandchild), 'the process the fake claude spawned is still running');
  });

  it('kills a child that ignores SIGTERM once its leader has gone', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-fake-ignore-'));
    const pidFile = path.join(dir, 'pid');
    const script = path.join(dir, 'stubborn');
    fs.writeFileSync(
      script,
      `#!/bin/sh
(trap '' TERM; sleep 60) </dev/null >/dev/null 2>&1 &
echo $! > '${pidFile}.tmp'; mv '${pidFile}.tmp' '${pidFile}'
sleep 60
`,
      { mode: 0o755 },
    );
    const ac = new AbortController();
    const proc = startProcess(script, [], { signal: ac.signal, killGraceMs: 30_000 });
    try {
      await waitForFile(pidFile);
      const stubborn = Number.parseInt(fs.readFileSync(pidFile, 'utf8'), 10);
      ac.abort();
      const res = await proc.result;
      assert.equal(res.aborted, true);
      assert.ok(await gone(stubborn), 'a child that ignored SIGTERM survived the stop');
    } finally {
      try {
        process.kill(-(proc.pid as number), 'SIGKILL');
      } catch {
        // already gone
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reaps a fake claude whose test never stopped it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-fake-reap-'));
    const dump = path.join(dir, 'dump');
    const bin = fakeClaude(path.join(dir, 'bin'), {
      lines: fixtureLines('success'),
      dump,
      holdUntil: path.join(dir, 'never'),
      grandchild: true,
    });
    const proc = startProcess(bin, [], { input: 'prompt' });
    await waitForFile(path.join(dump, 'grandchild'));
    const pids = fakeClaudePids(dump);
    assert.ok(pids.claude !== undefined && pids.grandchild !== undefined);
    reapFakeClaudes();
    await proc.result;
    assert.ok(await gone(pids.claude));
    assert.ok(await gone(pids.grandchild));
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
