import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { realOrphanDeps } from '../src/runs/orphan-ps.js';
import { createLogger } from '../src/log.js';
import type { OrphanDeps } from '../src/queue/orphans.js';
import { recoverInterruptedRuns, RETRY_FAILED_NOTE, RETRY_NOTE } from '../src/queue/recovery.js';
import type { Store, TaskRecord } from '../src/store/index.js';
import { queueRig } from './support/queue-rig.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

const log = createLogger({ name: 'test', sink: () => undefined });
const none: OrphanDeps = { list: () => Promise.resolve([]), kill: () => undefined, sleep: () => Promise.resolve() };
const empty = { requeued: [], escalated: [], ended: 0, bartlebyInterrupted: 0 };

function openRun(store: Store, task: TaskRecord, isRetry: boolean): void {
  store.runs.start({
    task: task.handle,
    host: 'mac',
    folder: '/x',
    job_commit: 'abcdef0123',
    job_folder_dirty: false,
    is_retry: isRetry,
  });
}

describe('recoverInterruptedRuns', () => {
  it('requeues an interrupted first run and the next dispatch is a retry', async () => {
    const rig = await queueRig();
    const task = rig.reviews(1);
    openRun(rig.store, task, false);
    const result = await recoverInterruptedRuns(rig.store, log, none);
    assert.deepEqual(result, { ...empty, requeued: [task.handle] });
    assert.equal(rig.store.runs.last(task.handle)?.outcome, 'interrupted');
    const after = rig.store.tasks.get(task.handle);
    assert.equal(after.status, 'new');
    assert.ok(after.notes.includes(RETRY_NOTE));
    await rig.queue.pump();
    assert.equal(rig.mac.requests[0]?.isRetry, true);
  });

  it('escalates when the retry itself was interrupted', async () => {
    const rig = await queueRig();
    const task = rig.reviews(1);
    openRun(rig.store, task, true);
    const result = await recoverInterruptedRuns(rig.store, log, none);
    assert.deepEqual(result, { ...empty, escalated: [task.handle] });
    const after = rig.store.tasks.get(task.handle);
    assert.equal(after.status, 'needs feedback');
    assert.ok(after.notes.includes(RETRY_FAILED_NOTE));
    await rig.queue.pump();
    assert.equal(rig.mac.requests.length, 0);
  });

  it('dispatches the retry with the retry flag and does not run a third time when it fails', async () => {
    const rig = await queueRig();
    const task = rig.reviews(1);
    openRun(rig.store, task, false);
    await recoverInterruptedRuns(rig.store, log, none);
    await rig.queue.pump();
    assert.equal(rig.mac.requests.length, 1);
    rig.store.tasks.escalate(task.handle, 'failed again');
    rig.mac.finish(task.handle, rig.mac.report('failed'));
    await new Promise((r) => setImmediate(r));
    await rig.queue.pump();
    assert.equal(rig.mac.requests.length, 1);
    assert.equal(rig.store.tasks.get(task.handle).status, 'needs feedback');
  });

  it('keeps a second recovery with no run started from granting another retry or escalating', async () => {
    const rig = await queueRig();
    const task = rig.reviews(1);
    openRun(rig.store, task, false);
    await recoverInterruptedRuns(rig.store, log, none);
    const second = await recoverInterruptedRuns(rig.store, log, none);
    assert.deepEqual(second, empty);
    assert.equal(rig.store.tasks.get(task.handle).status, 'new');
    await rig.queue.pump();
    assert.equal(rig.mac.requests[0]?.isRetry, true);
  });

  it('leaves a cancelled task untouched', async () => {
    const rig = await queueRig();
    const task = rig.reviews(1);
    openRun(rig.store, task, false);
    rig.store.tasks.cancel(task.handle);
    const before = rig.store.tasks.get(task.handle);
    const result = await recoverInterruptedRuns(rig.store, log, none);
    assert.deepEqual(result, empty);
    assert.deepEqual(rig.store.tasks.get(task.handle), before);
    assert.equal(rig.store.runs.last(task.handle)?.outcome, 'interrupted');
  });

  it('does nothing when no run is open', async () => {
    const rig = await queueRig();
    rig.reviews(1);
    assert.deepEqual(await recoverInterruptedRuns(rig.store, log, none), empty);
  });

  it('ends the tagged leftover agent before it requeues the task', async () => {
    const rig = await queueRig();
    const task = rig.reviews(1);
    const run = rig.store.runs.start({
      task: task.handle,
      host: 'mac',
      folder: '/x',
      job_commit: 'abcdef0123',
      job_folder_dirty: false,
      run_key: 'tk_k-1-abcd',
    });
    rig.store.runs.setProcess(run.id, 900);
    const events: string[] = [];
    let alive = true;
    const orphans: OrphanDeps = {
      list: () => {
        events.push(`list:${rig.store.tasks.get(task.handle).status}`);
        return Promise.resolve(alive ? [{ pid: 900, pgid: 900, command: 'claude FRIDAY_RUN=tk_k-1-abcd' }] : []);
      },
      kill: (target, signal) => {
        events.push(`kill:${target}:${signal}`);
        alive = false;
      },
      sleep: () => Promise.resolve(),
    };
    const result = await recoverInterruptedRuns(rig.store, log, orphans);
    assert.equal(result.ended, 1);
    assert.deepEqual(result.requeued, [task.handle]);
    assert.deepEqual(events.slice(0, 3), ['list:in progress', 'kill:-900:SIGTERM', 'kill:900:SIGTERM']);
    assert.equal(rig.store.tasks.get(task.handle).status, 'new');
  });

  it('logs and signals nothing for an old run with no run key, and still requeues it', async () => {
    const rig = await queueRig();
    const task = rig.reviews(1);
    openRun(rig.store, task, false);
    const lines: Record<string, unknown>[] = [];
    const logged = createLogger({ name: 'test', sink: (l) => lines.push(JSON.parse(l) as Record<string, unknown>) });
    const calls: string[] = [];
    const orphans: OrphanDeps = {
      list: () => {
        calls.push('list');
        return Promise.resolve([]);
      },
      kill: () => calls.push('kill'),
      sleep: () => Promise.resolve(),
    };
    const result = await recoverInterruptedRuns(rig.store, logged, orphans);
    assert.deepEqual(calls, []);
    assert.deepEqual(result.requeued, [task.handle]);
    assert.ok(lines.some((l) => l['msg'] === 'no process record for an interrupted run'));
  });

  it('requeues the task even when the process list cannot be read', async () => {
    const rig = await queueRig();
    const task = rig.reviews(1);
    rig.store.runs.start({
      task: task.handle,
      host: 'mac',
      folder: '/x',
      job_commit: 'abcdef0123',
      job_folder_dirty: false,
      run_key: 'tk_k-1-abcd',
    });
    const orphans: OrphanDeps = {
      list: () => Promise.reject(new Error('ps failed')),
      kill: () => undefined,
      sleep: () => Promise.resolve(),
    };
    const result = await recoverInterruptedRuns(rig.store, log, orphans);
    assert.deepEqual(result.requeued, [task.handle]);
  });

  it('counts the interrupted Bartleby runs', async () => {
    const rig = await queueRig();
    const task = rig.reviews(1);
    rig.store.runs.start({
      task: task.handle,
      host: 'bartleby',
      folder: '/x',
      job_commit: 'abcdef0123',
      job_folder_dirty: false,
    });
    const result = await recoverInterruptedRuns(rig.store, log, none);
    assert.equal(result.bartlebyInterrupted, 1);
  });

  it('ends several stubborn runs within one shared grace period', async () => {
    const rig = await queueRig();
    const keys = ['tk_a-1-aaaa', 'tk_b-1-bbbb', 'tk_c-1-cccc'];
    for (const [i, key] of keys.entries()) {
      const task = rig.reviews(i + 1);
      const run = rig.store.runs.start({
        task: task.handle,
        host: 'mac',
        folder: '/x',
        job_commit: 'abcdef0123',
        job_folder_dirty: false,
        run_key: key,
      });
      rig.store.runs.setProcess(run.id, 900 + i);
    }
    const alive = new Set([900, 901, 902]);
    let now = 0;
    const waiting: { wake: number; resolve: () => void }[] = [];
    let finished = false;
    const driver = (async () => {
      while (!finished) {
        await new Promise((r) => setImmediate(r));
        if (waiting.length === 0) continue;
        waiting.sort((a, b) => a.wake - b.wake);
        const next = waiting[0] as { wake: number };
        now = next.wake;
        for (const w of waiting.splice(0, waiting.filter((x) => x.wake === next.wake).length)) w.resolve();
      }
    })();
    const orphans: OrphanDeps = {
      list: () =>
        Promise.resolve([...alive].map((pid) => ({ pid, pgid: pid, command: `claude FRIDAY_RUN=${keys[pid - 900]}` }))),
      kill: (target, signal) => {
        if (signal === 'SIGKILL') alive.delete(Math.abs(target));
      },
      sleep: (ms) =>
        new Promise((resolve) => {
          waiting.push({ wake: now + ms, resolve });
        }),
    };
    const result = await recoverInterruptedRuns(rig.store, log, orphans);
    finished = true;
    await driver;
    assert.equal(result.ended, 3);
    assert.equal(result.requeued.length, 3);
    assert.ok(now <= 6000, `recovery waited ${now} ms in total`);
  });

  it('does not let a hung process lister hold recovery, and requeues the task without signalling', async () => {
    const rig = await queueRig();
    const task = rig.reviews(1);
    rig.store.runs.start({
      task: task.handle,
      host: 'mac',
      folder: '/x',
      job_commit: 'abcdef0123',
      job_folder_dirty: false,
      run_key: 'tk_k-1-abcd',
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-hung-ps-'));
    const psBin = path.join(dir, 'ps');
    fs.writeFileSync(psBin, '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });
    const lines: Record<string, unknown>[] = [];
    const logged = createLogger({ name: 'test', sink: (l) => lines.push(JSON.parse(l) as Record<string, unknown>) });
    const started = Date.now();
    try {
      const result = await recoverInterruptedRuns(rig.store, logged, realOrphanDeps({ psBin, timeoutMs: 300 }));
      assert.deepEqual(result.requeued, [task.handle]);
      assert.ok(Date.now() - started < 10_000);
      assert.ok(lines.some((l) => l['level'] === 'warn' && String(l['msg']).startsWith('could not look for leftover')));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
