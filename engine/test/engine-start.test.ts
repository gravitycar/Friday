import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { MemoryTokenStore } from '../src/credentials/tokens.js';
import { startEngine } from '../src/engine.js';
import { createLogger } from '../src/log.js';
import { EngineClient } from '../src/api/client.js';
import { ApiSocketInUseError } from '../src/api/errors.js';
import { apiSocketPath, runFilesRoot } from '../src/paths.js';
import type { OrphanDeps } from '../src/queue/orphans.js';
import { RETRY_NOTE } from '../src/queue/recovery.js';
import { DEFAULT_ENGINE_SETTINGS } from '../src/settings/engine-settings.js';
import { BartlebyUnreachableError } from '../src/bartleby/errors.js';
import { FakeBartlebyRemote } from './support/fake-bartleby.js';
import { makeJobsCheckout } from './support/bartleby-rig.js';
import { fakeClaude, fixtureLines } from './support/fake-claude.js';
import { FakeClock } from './support/fake-clock.js';
import { FakeLauncher } from './support/fake-launcher.js';
import { FakeGitLab, fakeClient } from './support/fake-gitlab.js';
import { makeCheckout } from './support/job-fixtures.js';
import { WEEKDAY_MD } from './support/scheduler-rig.js';
import { testStore } from './support/store.js';
import { restoreRoot, tempRoot } from './support/temp-root.js';

afterEach(restoreRoot);

async function options(): Promise<{
  opts: Parameters<typeof startEngine>[0];
  lines: Record<string, unknown>[];
  calls: { count: number };
}> {
  const root = tempRoot();
  const checkout = await makeCheckout({ 'jobs/reviews/job.md': WEEKDAY_MD });
  const lines: Record<string, unknown>[] = [];
  const calls = { count: 0 };
  const log = createLogger({ name: 'test', sink: (l) => lines.push(JSON.parse(l) as Record<string, unknown>) });
  const fake = new FakeGitLab([['GET user', () => ({ id: 7, username: 'mike' })]]);
  return {
    lines,
    calls,
    opts: {
      log,
      clock: new FakeClock('2026-12-14T16:00:00.000Z'),
      tokens: new MemoryTokenStore(),
      gitlab: fakeClient(fake),
      settingsLoader: () => Promise.resolve({ ...DEFAULT_ENGINE_SETTINGS, checkout_path: checkout }),
      lockFile: path.join(root, 'engine.lock'),
      prechecks: {
        reviews: () => {
          calls.count++;
          return Promise.resolve({ findings: [] });
        },
      },
    },
  };
}

describe('startEngine', () => {
  it('loads jobs before the first tick, then stops cleanly and can start again', async () => {
    const { opts, calls } = await options();
    const handle = await startEngine(opts);
    assert.equal(handle.context.jobs.runnable('reviews'), true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await handle.context.scheduler.idle();
    assert.equal(calls.count, 1);
    await handle.stop('test');
    await handle.stop('again');
    const again = await startEngine({ ...(await options()).opts, lockFile: opts?.lockFile });
    await again.stop('test');
  });

  it('refuses to start while another engine holds the lock', async () => {
    const { opts } = await options();
    const handle = await startEngine(opts);
    await assert.rejects(startEngine(opts), /already running/);
    await handle.stop('test');
  });

  it('runs the first sweep at start', async () => {
    const { opts, lines } = await options();
    const handle = await startEngine(opts);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(lines.some((l) => l['msg'] === 'work folder sweep finished'));
    assert.equal(handle.context.workspaceProblem, null);
    await handle.stop('test');
  });

  it('records a workspace problem and still runs cycles when the work root is a symlink', async () => {
    const { opts, calls } = await options();
    const work = path.join(process.env['FRIDAY_ROOT'] ?? '', 'work');
    const target = path.join(path.dirname(opts?.lockFile ?? ''), 'elsewhere');
    fs.mkdirSync(target, { recursive: true });
    fs.rmSync(work, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(work), { recursive: true });
    fs.symlinkSync(target, work);
    const handle = await startEngine(opts);
    assert.ok(handle.context.workspaceProblem);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await handle.context.scheduler.idle();
    assert.equal(calls.count, 1);
    await handle.stop('test');
  });
  it('sweeps run folders and requeues an interrupted run before the first pump', async () => {
    const { opts } = await options();
    const t = testStore();
    const task = t.store.tasks.create({ job: 'reviews', ref: 'g/p!1', subject: 's', created_by: 'job' });
    t.store.runs.start({
      task: task.handle,
      host: 'mac',
      folder: '/x',
      job_commit: 'abcdef0123',
      job_folder_dirty: false,
    });
    const stray = path.join(runFilesRoot(), 'leftover-run');
    fs.mkdirSync(stray, { recursive: true });
    const mac = new FakeLauncher('mac');
    const handle = await startEngine({ ...opts, store: t.store, launchers: { mac } });
    for (let i = 0; i < 100 && mac.requests.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(fs.existsSync(stray), false);
    assert.equal(mac.requests.length, 1);
    assert.equal(mac.requests[0]?.isRetry, true);
    assert.ok(handle.context.store.tasks.get(task.handle).notes.includes(RETRY_NOTE));
    assert.equal(handle.context.controls.view().state, 'running');
    assert.equal(handle.context.queue.running().mac, 1);
    await handle.stop('test');
  });

  it('aborts active runs with shutdown on stop and leaves their runs open', async () => {
    const { opts } = await options();
    const t = testStore();
    const task = t.store.tasks.create({ job: 'reviews', ref: 'g/p!2', subject: 's', created_by: 'job' });
    const mac = new FakeLauncher('mac');
    const handle = await startEngine({ ...opts, store: t.store, launchers: { mac } });
    for (let i = 0; i < 100 && mac.requests.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(mac.requests.length, 1);
    t.store.runs.start({
      task: task.handle,
      host: 'mac',
      folder: '/x',
      job_commit: 'abcdef0123',
      job_folder_dirty: false,
    });
    await handle.stop('test');
    assert.equal(mac.requests[0]?.signal.aborted, true);
    assert.equal(mac.requests[0]?.signal.reason, 'shutdown');
    const reopened = t.reopen();
    assert.equal(reopened.runs.open().length, 1);
    assert.equal(reopened.runs.open()[0]?.task_handle, task.handle);
    reopened.close();
  });

  it('keeps a Mac task new and logs one error when no MCP launch command is set up', async () => {
    const { opts, lines } = await options();
    const t = testStore();
    const task = t.store.tasks.create({ job: 'reviews', ref: 'g/p!3', subject: 's', created_by: 'job' });
    const handle = await startEngine({ ...opts, store: t.store, claudeBin: '/bin/echo', mcpLaunch: null });
    await new Promise((resolve) => setTimeout(resolve, 100));
    await handle.context.queue.pump();
    await handle.context.queue.pump();
    const reopened = t.reopen();
    assert.equal(reopened.tasks.get(task.handle).status, 'new');
    reopened.close();
    const errors = lines.filter(
      (l) => l['level'] === 'error' && /MCP server command is not set up/.test(String(l['msg'])),
    );
    assert.equal(errors.length, 1);
    assert.equal(handle.context.queue.running().mac, 0);
    await handle.stop('test');
  });

  it('starts no run once shutdown has begun', async () => {
    const { opts } = await options();
    const t = testStore();
    const mac = new FakeLauncher('mac');
    const handle = await startEngine({ ...opts, store: t.store, launchers: { mac } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    t.store.tasks.create({ job: 'reviews', ref: 'g/p!9', subject: 's', created_by: 'job' });
    const stopping = handle.stop('test');
    handle.context.queue.wake();
    await stopping;
    assert.equal(mac.requests.length, 0);
  });
  it('creates the API socket at start, serves status over it, and removes it at stop', async () => {
    const { opts } = await options();
    const handle = await startEngine(opts);
    const sock = apiSocketPath();
    assert.ok(fs.lstatSync(sock).isSocket());
    assert.equal(fs.statSync(sock).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(sock)).mode & 0o777, 0o700);
    assert.equal(handle.context.api?.socketPath, sock);
    const client = new EngineClient({ socketPath: sock, timeoutMs: 5_000 });
    const status = await client.call('engine.status', {});
    assert.equal(status.state, 'running');
    await client.close();
    await handle.stop('test');
    assert.equal(fs.existsSync(sock), false);
  });

  it('leaves a connected client unable to reach the engine once it has stopped', async () => {
    const { opts } = await options();
    const handle = await startEngine(opts);
    const client = new EngineClient({ socketPath: apiSocketPath(), timeoutMs: 2_000 });
    await client.call('engine.status', {});
    await handle.stop('test');
    await assert.rejects(client.call('engine.status', {}));
    await client.close();
  });

  it('opens no socket when the API is turned off', async () => {
    const { opts } = await options();
    const handle = await startEngine({ ...opts, api: false });
    assert.equal(handle.context.api, null);
    assert.equal(fs.existsSync(apiSocketPath()), false);
    await handle.stop('test');
  });

  it('removes a stale socket at start and refuses to start over a path that is not a socket', async () => {
    const { opts } = await options();
    const sock = apiSocketPath();
    fs.mkdirSync(path.dirname(sock), { recursive: true });
    fs.writeFileSync(sock, 'not a socket');
    await assert.rejects(startEngine(opts), ApiSocketInUseError);
    assert.equal(fs.readFileSync(sock, 'utf8'), 'not a socket');
    fs.rmSync(sock);
    const handle = await startEngine(opts);
    assert.ok(fs.lstatSync(sock).isSocket());
    await handle.stop('test');
  });

  it('registers the Bartleby host and clone keeper, so Bartleby tasks wait when it is down', async () => {
    const { opts } = await options();
    const checkout = await makeCheckout({
      'jobs/reviews/job.md': WEEKDAY_MD,
      'jobs/ad-hoc/job.md': '---\nname: Ask Friday\nmode: dry-run\nmodel: opus\nbudget_usd: 5\n---\n{{task_prompt}}\n',
    });
    const remote = new FakeBartlebyRemote();
    remote.failures.set('ping', new BartlebyUnreachableError('down'));
    const t = testStore();
    const task = t.store.tasks.create({
      job: 'ad-hoc',
      ref: 'adhoc-1',
      subject: 's',
      created_by: 'mike',
      prompt: 'x',
      run_host: 'bartleby',
    });
    const handle = await startEngine({
      ...opts,
      store: t.store,
      bartlebyRemote: remote,
      settingsLoader: () => Promise.resolve({ ...DEFAULT_ENGINE_SETTINGS, checkout_path: checkout }),
    });
    for (let i = 0; i < 200 && !t.store.tasks.get(task.handle).notes.includes('Waiting for Bartleby'); i++) {
      handle.context.queue.wake();
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(t.store.tasks.get(task.handle).notes.includes('Waiting for Bartleby'));
    assert.ok(remote.calls.includes('ping'));
    await handle.stop('test');
  });

  it('registers both push actions in the gate', async () => {
    const { opts } = await options();
    const checkout = await makeJobsCheckout();
    const t = testStore();
    const handle = await startEngine({
      ...opts,
      store: t.store,
      settingsLoader: () => Promise.resolve({ ...DEFAULT_ENGINE_SETTINGS, checkout_path: checkout }),
    });
    try {
      const cases = [
        ['mr-comments', 'push_branch'],
        ['rebases', 'force_push_branch'],
      ] as const;
      for (const [job, action] of cases) {
        const task = t.store.tasks.create({ job, ref: 'metarouter/ion!4657', subject: 's', created_by: 'mike' });
        const out = await handle.context.gate.request(
          { task: task.handle, runId: null, origin: 'agent' },
          { action, ref: 'metarouter/ion!4657', branch: 'feat', commit: 'a'.repeat(40) },
        );
        assert.equal(out.result, 'refused');
        assert.match(String(out.reason), /only from a Bartleby handback/, action);
      }
    } finally {
      await handle.stop('test');
    }
  });

  it('hands a finished Bartleby run to the real handback processor', async () => {
    const { opts } = await options();
    const checkout = await makeJobsCheckout();
    const t = testStore();
    const task = t.store.tasks.create({
      job: 'ad-hoc',
      ref: 'adhoc-1',
      subject: 's',
      created_by: 'mike',
      prompt: 'x',
      run_host: 'bartleby',
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-es-'));
    const lines = fixtureLines('success').map((l) =>
      l
        .replaceAll('__CWD__', `/srv/quickwin/work/${task.handle}`)
        .replace(/"mcp_servers":\[[^\]]*\]/, '"mcp_servers":[]'),
    );
    const outbox = JSON.stringify({ version: 1, actions: [], finish: { status: 'done-auto', notes: 'finished' } });
    const remote = new FakeBartlebyRemote({
      claudeBin: fakeClaude(path.join(dir, 'bin'), { lines, dump: path.join(dir, 'dump') }),
      outbox,
      files: { outbox: { kind: 'file', size: outbox.length }, bundle: null },
    });
    const handle = await startEngine({
      ...opts,
      store: t.store,
      bartlebyRemote: remote,
      settingsLoader: () => Promise.resolve({ ...DEFAULT_ENGINE_SETTINGS, checkout_path: checkout }),
    });
    try {
      for (let i = 0; i < 400 && t.store.tasks.get(task.handle).status !== 'done-auto'; i++) {
        handle.context.queue.wake();
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(t.store.tasks.get(task.handle).status, 'done-auto');
      assert.deepEqual(remote.reads, ['outbox']);
    } finally {
      await handle.stop('test');
    }
  });

  describe('recovery of leftover agents', () => {
    const orphanDeps = (events: string[], delayMs = 0): OrphanDeps => {
      let alive = true;
      return {
        list: async () => {
          await new Promise((r) => setTimeout(r, delayMs));
          events.push('list');
          return alive ? [{ pid: 900, pgid: 900, command: 'claude FRIDAY_RUN=tk_k-1-abcd' }] : [];
        },
        kill: (target, signal) => {
          events.push(`kill:${target}:${signal}`);
          alive = false;
        },
        sleep: () => Promise.resolve(),
      };
    };

    it('finishes ending a leftover agent before the queue starts', async () => {
      const { opts } = await options();
      const t = testStore();
      const task = t.store.tasks.create({ job: 'reviews', ref: 'g/p!1', subject: 's', created_by: 'job' });
      const run = t.store.runs.start({
        task: task.handle,
        host: 'mac',
        folder: '/x',
        job_commit: 'abcdef0123',
        job_folder_dirty: false,
        run_key: 'tk_k-1-abcd',
      });
      t.store.runs.setProcess(run.id, 900);
      const events: string[] = [];
      const mac = new FakeLauncher('mac');
      const handle = await startEngine({
        ...opts,
        store: t.store,
        launchers: { mac },
        orphans: orphanDeps(events, 80),
      });
      assert.deepEqual(events.slice(0, 3), ['list', 'kill:-900:SIGTERM', 'kill:900:SIGTERM']);
      assert.equal(events.includes('kill:-900:SIGKILL'), false);
      for (let i = 0; i < 100 && mac.requests.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
      assert.equal(mac.requests[0]?.isRetry, true);
      await handle.stop('test');
    });

    async function interruptedBartlebyRun(remote: FakeBartlebyRemote): Promise<{
      handle: Awaited<ReturnType<typeof startEngine>>;
      lines: Record<string, unknown>[];
      status: () => string;
    }> {
      const { opts, lines } = await options();
      const checkout = await makeJobsCheckout();
      const t = testStore();
      const task = t.store.tasks.create({
        job: 'ad-hoc',
        ref: 'adhoc-1',
        subject: 's',
        created_by: 'mike',
        prompt: 'x',
        run_host: 'bartleby',
      });
      t.store.runs.start({
        task: task.handle,
        host: 'bartleby',
        folder: '/x',
        job_commit: 'abcdef0123',
        job_folder_dirty: false,
        run_key: 'tk_k-1-abcd',
      });
      const handle = await startEngine({
        ...opts,
        store: t.store,
        bartlebyRemote: remote,
        orphans: orphanDeps([]),
        settingsLoader: () => Promise.resolve({ ...DEFAULT_ENGINE_SETTINGS, checkout_path: checkout }),
      });
      for (let i = 0; i < 600 && !remote.calls.includes('prepare'); i++) {
        handle.context.queue.wake();
        await new Promise((r) => setTimeout(r, 25));
      }
      return { handle, lines, status: () => t.store.tasks.get(task.handle).status };
    }

    it('sends one stop to Bartleby before the retry prepares', async () => {
      const remote = new FakeBartlebyRemote();
      const { handle } = await interruptedBartlebyRun(remote);
      assert.equal(remote.calls.filter((c) => c === 'stopAll').length, 1);
      assert.ok(remote.calls.indexOf('stopAll') < remote.calls.indexOf('prepare'));
      assert.ok(remote.calls.indexOf('prepare') > 0);
      await handle.stop('test');
    });

    it('logs a warning and still retries when the stop to Bartleby fails', async () => {
      const remote = new FakeBartlebyRemote();
      remote.failures.set('stopAll', new BartlebyUnreachableError('down'));
      const { handle, lines } = await interruptedBartlebyRun(remote);
      assert.ok(lines.some((l) => l['msg'] === 'could not stop leftover Bartleby processes' && l['level'] === 'warn'));
      assert.ok(remote.calls.includes('prepare'));
      await handle.stop('test');
    });
  });
});
