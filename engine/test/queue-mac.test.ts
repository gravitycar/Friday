import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { JobLibrary } from '../src/jobs/library.js';
import { createLogger } from '../src/log.js';
import { EngineControls } from '../src/queue/controls.js';
import { MacHost, resolveClaudeBin } from '../src/queue/mac-host.js';
import { RunQueue } from '../src/queue/queue.js';
import { EngineSettingsCache } from '../src/settings-cache.js';
import { DEFAULT_ENGINE_SETTINGS } from '../src/settings/engine-settings.js';
import { fixtureLines } from './support/fake-claude.js';
import { FakeClock } from './support/fake-clock.js';
import { makeRunRig, type RunRig } from './support/run-rig.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

async function macRig(
  claude: Parameters<RunRig['launcher']>[0],
  start = '2026-12-13T20:00:00.000Z',
): Promise<{
  rig: RunRig;
  queue: RunQueue;
  controls: EngineControls;
  clock: FakeClock;
}> {
  const rig = await makeRunRig();
  const log = createLogger({ name: 'test', sink: () => undefined });
  const clock = new FakeClock(start);
  const settingsFile = { ...DEFAULT_ENGINE_SETTINGS, checkout_path: rig.checkout, run_limits: { mac: 1 } };
  const settings = new EngineSettingsCache({ load: () => Promise.resolve(settingsFile), log });
  await settings.refresh();
  const jobs = new JobLibrary({
    store: rig.store,
    log,
    now: () => clock.now(),
    settings: () => Promise.resolve(settingsFile),
  });
  await jobs.refresh();
  const host = new MacHost({ launcher: rig.launcher(claude), problem: () => null });
  const queue = new RunQueue({ store: rig.store, jobs, settings, clock, log, launchers: { mac: host } });
  const controls = new EngineControls({ store: rig.store, queue, clock, log });
  queue.attachControls(controls);
  return { rig, queue, controls, clock };
}

async function waitFor(check: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !check(); i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(check(), 'condition did not become true in time');
}

describe('Mac host through the real launcher', () => {
  it('kills the agent on stop and leaves the task needing feedback', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-hold-'));
    const { rig, queue, controls } = await macRig({
      lines: fixtureLines('success'),
      holdUntil: path.join(dir, 'never'),
    });
    await queue.pump();
    await waitFor(() => fs.existsSync(path.join(rig.dump, 'argv')));
    assert.equal(queue.running().mac, 1);
    const view = await controls.stop();
    assert.equal(view.state, 'stopped');
    assert.equal(queue.running().mac, 0);
    assert.equal(rig.store.runs.last(rig.task.handle)?.outcome, 'stopped');
    const task = rig.store.tasks.get(rig.task.handle);
    assert.equal(task.status, 'needs feedback');
    assert.match(task.notes, /Stopped by Mike\./);
    await queue.stop();
  });

  it('pauses on a usage limit until the reported reset and starts no second task before it', async () => {
    const { rig, queue, controls, clock } = await macRig({ lines: fixtureLines('rate-limited'), exitCode: 1 });
    const second = rig.store.tasks.create({ job: 'ad-hoc', ref: 'adhoc-2', subject: 'two', created_by: 'mike' });
    await queue.pump();
    await waitFor(() => rig.store.runs.last(rig.task.handle)?.outcome === 'usage_limit');
    await queue.idle();
    const view = controls.view();
    assert.equal(view.state, 'paused_usage');
    assert.equal(view.usage_paused_until, new Date(1797209400 * 1000).toISOString());
    assert.equal(rig.store.tasks.get(rig.task.handle).status, 'new');
    await clock.advance(60 * 60_000);
    await queue.pump();
    assert.equal(rig.store.runs.forTask(second.handle).length, 0);
    assert.equal(rig.store.tasks.get(second.handle).status, 'new');
    await queue.stop();
  });

  it('escalates a budget stop with a note naming the budget and the cost', async () => {
    const { rig, queue } = await macRig({ lines: fixtureLines('budget'), exitCode: 1 });
    await queue.pump();
    await waitFor(() => rig.store.runs.last(rig.task.handle)?.outcome === 'budget_cap');
    await queue.idle();
    const task = rig.store.tasks.get(rig.task.handle);
    assert.equal(task.status, 'needs feedback');
    assert.match(task.notes, /\$5 budget cap/);
    assert.match(task.notes, /5\.03/);
    await queue.stop();
  });
});

describe('MacHost', () => {
  it('is ready only when no problem is reported and a launcher exists', async () => {
    const rig = await makeRunRig();
    const launcher = rig.launcher({ lines: [] });
    assert.equal(await new MacHost({ launcher, problem: () => null }).ready(), null);
    assert.equal(
      await new MacHost({ launcher, problem: () => 'work folders are broken' }).ready(),
      'work folders are broken',
    );
    assert.equal(await new MacHost({ launcher: null, problem: () => null }).ready(), 'Mac runs are not set up.');
  });

  it('gives the reported problem before the missing launcher reason', async () => {
    assert.equal(await new MacHost({ launcher: null, problem: () => 'first' }).ready(), 'first');
  });

  it('rejects a run when no launcher is set up', async () => {
    const rig = await makeRunRig();
    await assert.rejects(
      new MacHost({ launcher: null, problem: () => null }).run({
        task: rig.task,
        job: rig.job,
        isRetry: false,
        signal: new AbortController().signal,
      }),
      /not set up/,
    );
  });
});

describe('resolveClaudeBin', () => {
  function makeBin(dir: string, executable: boolean): string {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'claude');
    fs.writeFileSync(file, '#!/bin/sh\n', { mode: executable ? 0o755 : 0o644 });
    return file;
  }

  it('finds the first executable claude on PATH', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-path-'));
    const plain = makeBin(path.join(root, 'a'), false);
    const good = makeBin(path.join(root, 'b'), true);
    const later = makeBin(path.join(root, 'c'), true);
    assert.ok(plain && later);
    assert.equal(
      resolveClaudeBin([path.join(root, 'a'), path.join(root, 'b'), path.join(root, 'c')].join(path.delimiter)),
      good,
    );
  });

  it('ignores relative and empty PATH entries and a directory named claude', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-path-'));
    fs.mkdirSync(path.join(root, 'd', 'claude'), { recursive: true });
    const found = resolveClaudeBin(['', 'relative/bin', path.join(root, 'd')].join(path.delimiter));
    assert.notEqual(found, path.join(root, 'd', 'claude'));
    assert.ok(found === null || path.isAbsolute(found));
  });

  it('returns null or the local fallback when PATH is empty', () => {
    const found = resolveClaudeBin('');
    assert.ok(found === null || found === path.join(os.homedir(), '.local', 'bin', 'claude'));
  });
});
