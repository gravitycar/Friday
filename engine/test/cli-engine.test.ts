import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, describe, it } from 'node:test';
import { callEngine, EngineApiError, EngineUnreachableError } from '../src/api/client.js';
import { checkResult } from '../src/api/validate.js';
import type { EngineStatus } from '../src/api/generated/contract-types.js';
import { EXIT, runCli, usageText, type CliDeps } from '../src/cli/cli.js';
import { installService } from '../src/service/install.js';
import { STOP_TIMEOUT_MS } from '../src/cli/engine-commands.js';
import { apiSocketPath, appSupportDir, ensureDir } from '../src/paths.js';
import { EngineControls } from '../src/queue/controls.js';
import { createLogger } from '../src/log.js';
import { testApi } from './support/api.js';
import { loadFixtures } from './support/contract-fixtures.js';
import { FakeSystem } from './support/fake-system.js';
import { startFixtureServer, type FixtureServer } from './support/fixture-server.js';
import { restoreRoot, tempRoot } from './support/temp-root.js';

function rig(over: Partial<CliDeps> = {}) {
  let out = '';
  let err = '';
  const sink = (f: (s: string) => void) =>
    new Writable({
      write(chunk: Buffer, _enc, cb) {
        f(chunk.toString());
        cb();
      },
    });
  const stdin = new PassThrough();
  const stdout = sink((s) => (out += s));
  const sys = new FakeSystem();
  const seen: { token: unknown[]; mcp: number } = { token: [], mcp: 0 };
  const deps: CliDeps = {
    io: { stdin, stdout, stderr: sink((s) => (err += s)) },
    env: {},
    call: callEngine,
    service: () => sys.deps(),
    tokenSetup: (kind, io) => {
      seen.token.push([kind, io.input === stdin, io.output === stdout]);
      return Promise.resolve('stored');
    },
    mcp: (...args: unknown[]) => {
      seen.mcp += 1;
      assert.equal(args.length, 0);
      return Promise.resolve();
    },
    ...over,
  };
  return { deps, out: () => out, err: () => err, seen, sys };
}

const statusFixtures = (name: string) => loadFixtures().filter((f) => f.file.includes(name));

describe('friday command against fixtures', () => {
  let server: FixtureServer | undefined;
  afterEach(async () => {
    await server?.close();
    server = undefined;
    restoreRoot();
  });

  async function serve(filter: (file: string) => boolean = () => true) {
    tempRoot();
    ensureDir(appSupportDir());
    server = await startFixtureServer(
      apiSocketPath(),
      loadFixtures().filter((f) => filter(f.file)),
    );
  }

  it('shows a usage pause with a local end time and the service state', async () => {
    await serve((f) => !f.includes('engine.status/running') && !f.includes('engine.status/stopped'));
    const r = rig();
    r.sys.loaded.add(r.sys.label());
    assert.equal(await runCli(['status'], r.deps), EXIT.ok);
    assert.match(r.out(), /Friday engine: paused for usage until \w{3}, \w{3} \d+, \d+:\d\d (AM|PM)/);
    assert.match(r.out(), /Needs you: 3/);
    assert.match(r.out(), /Controls: pause, stop/);
    assert.match(r.out(), /Service: com\.gravitycar\.friday\.engine, pid 4211/);
    assert.match(r.out(), /Logs: /);
    assert.equal(statusFixtures('paused-usage').length, 1);
  });

  it('sends pause and resume and prints the state each answers', async () => {
    await serve();
    const r = rig();
    assert.equal(await runCli(['pause'], r.deps), EXIT.ok);
    assert.equal(await runCli(['resume'], r.deps), EXIT.ok);
    assert.deepEqual(
      server?.requests.map((q) => q.method),
      ['engine.pause', 'engine.resume'],
    );
    assert.match(r.out(), /Friday engine: /);
    assert.ok(!r.out().includes('Stopping ends'));
  });

  it('prints the stop warning before the state', async () => {
    await serve();
    const r = rig();
    assert.equal(await runCli(['stop'], r.deps), EXIT.ok);
    const warning = r.out().indexOf('Stopping ends every running agent; their tasks go to Friday Needs Me.');
    assert.ok(warning === 0);
    assert.ok(r.out().indexOf('Friday engine:') > warning);
  });

  it('asks stop for a 30 s wait and ignores a 12 s answer instead of calling it not running', async () => {
    const stopped: EngineStatus = {
      api_version: 1,
      engine_version: '0.1.0',
      state: 'stopped',
      usage_paused_until: null,
      controls: ['resume'],
      needs_me_count: 0,
      running: { mac: 0, bartleby: 0 },
    };
    const waits: (number | undefined)[] = [];
    const slowCall = ((method: string, _p: unknown, opts?: { timeoutMs?: number }) => {
      waits.push(opts?.timeoutMs);
      const limit = opts?.timeoutMs ?? 10_000;
      return limit >= 12_000
        ? Promise.resolve(stopped)
        : Promise.reject(new EngineUnreachableError('/x', new Error(`${method} no answer within ${limit} ms`)));
    }) as unknown as typeof callEngine;
    const r = rig({ call: slowCall });
    assert.equal(STOP_TIMEOUT_MS, 30_000);
    assert.equal(await runCli(['stop'], r.deps), EXIT.ok);
    assert.deepEqual(waits, [30_000]);
    assert.match(r.out(), /Friday engine: stopped/);
    assert.match(r.out(), /Controls: resume/);
  });

  it('prints an engine refusal and exits 1', async () => {
    await serve();
    const r = rig({
      call: () =>
        Promise.reject(new EngineApiError({ code: 'not_allowed', message: 'The engine is stopped.', field: null })),
    });
    assert.equal(await runCli(['pause'], r.deps), EXIT.failed);
    assert.match(r.err(), /The engine is stopped\./);
    assert.equal(r.out(), '');
  });

  it('reports an unreachable engine as exit 3 for every control', async () => {
    tempRoot();
    for (const c of ['pause', 'resume', 'stop', 'status']) {
      const r = rig();
      assert.equal(await runCli([c], r.deps), EXIT.notRunning, c);
      assert.match(r.err(), /Friday's engine is not running\. Start it with friday start\./);
    }
  });

  it('shows the service state and the log folder when status finds the engine down', async () => {
    tempRoot();
    const r = rig();
    assert.equal(await runCli(['status'], r.deps), EXIT.notRunning);
    assert.match(r.err(), /Service: com\.gravitycar\.friday\.engine, not loaded/);
    assert.match(r.err(), /Logs: /);
  });

  it('rethrows an unknown failure instead of printing a friendly line', async () => {
    const r = rig({ call: () => Promise.reject(new TypeError('boom')) });
    await assert.rejects(runCli(['status'], r.deps), TypeError);
    assert.equal(r.err(), '');
  });

  it('prints status json that passes the contract check', async () => {
    await serve();
    const r = rig();
    assert.equal(await runCli(['status', '--json'], r.deps), EXIT.ok);
    const parsed: unknown = JSON.parse(r.out());
    assert.doesNotThrow(() => checkResult('engine.status', parsed));
  });

  it('adds the settings problem line when settings.get is refused', async () => {
    await serve();
    const inner = callEngine;
    const r = rig({
      call: ((m: string, p: unknown, o: unknown) =>
        m === 'settings.get'
          ? Promise.reject(
              new EngineApiError({ code: 'engine_error', message: 'checkout_path is missing', field: null }),
            )
          : inner(m as 'engine.status', p as Record<string, never>, o as object)) as unknown as typeof callEngine,
    });
    assert.equal(await runCli(['status'], r.deps), EXIT.ok);
    assert.match(r.out(), /Engine settings: checkout_path is missing/);
  });

  it('hands token setup the process stdin and stdout and rejects extra words', async () => {
    const r = rig();
    assert.equal(await runCli(['token', 'setup', 'shortcut'], r.deps), EXIT.ok);
    assert.deepEqual(r.seen.token, [['shortcut', true, true]]);
    for (const argv of [
      ['token'],
      ['token', 'setup'],
      ['token', 'setup', 'gitlab', 'x'],
      ['token', 'show', 'gitlab'],
    ]) {
      assert.equal(await runCli(argv, rig().deps), EXIT.usage, argv.join(' '));
    }
  });

  it('prints the token setup result once', async () => {
    const line = 'GitLab token for mike saved to the Keychain.';
    const r = rig({
      tokenSetup: (_kind, io) => {
        io.output.write(`${line}\n`);
        return Promise.resolve(line);
      },
    });
    assert.equal(await runCli(['token', 'setup', 'gitlab'], r.deps), EXIT.ok);
    assert.equal(r.out().split(line).length - 1, 1);
  });

  it('runs the mcp server unbound with nothing on stdout, and refuses an empty-vs-set binding', async () => {
    const r = rig({ env: { FRIDAY_RUN_BINDING: '' } });
    assert.equal(await runCli(['mcp'], r.deps), EXIT.ok);
    assert.equal(r.seen.mcp, 1);
    assert.equal(r.out(), '');
    const bound = rig({ env: { FRIDAY_RUN_BINDING: 'rb_1' } });
    assert.equal(await runCli(['mcp'], bound.deps), EXIT.usage);
    assert.match(bound.err(), /friday mcp is for Mike's own sessions/);
    assert.equal(bound.seen.mcp, 0);
  });

  it('refuses install under a test root before touching the system', async () => {
    const r = rig({ env: { FRIDAY_ROOT: '/tmp/x' } });
    assert.equal(await runCli(['install'], r.deps), EXIT.usage);
    assert.equal(r.sys.calls.length, 0);
    assert.match(r.err(), /FRIDAY_ROOT/);
  });

  it('prints usage for help, no arguments and an unknown command', async () => {
    for (const argv of [[], ['help'], ['--help']]) {
      const r = rig();
      assert.equal(await runCli(argv, r.deps), EXIT.ok);
      assert.equal(r.out(), usageText());
    }
    const r = rig();
    assert.equal(await runCli(['frobnicate'], r.deps), EXIT.usage);
    assert.match(r.err(), /Unknown command frobnicate\./);
    assert.match(r.err(), /Usage: friday/);
    assert.match(usageText(), /friday poc|poc <args>/);
    assert.match(usageText(), /act/);
  });

  it('starts only when the engine is down, and says when it is already running', async () => {
    await serve();
    const r = rig();
    assert.equal(await runCli(['start'], r.deps), EXIT.ok);
    assert.match(r.out(), /^Already running\./);
    assert.equal(r.sys.calls.length, 0);
  });

  it('reports a not-installed service from start as exit 1', async () => {
    tempRoot();
    const r = rig();
    r.sys.engineAnswers = false;
    assert.equal(await runCli(['start'], r.deps), EXIT.failed);
    assert.match(r.err(), /not installed/);
  });

  it('adds the resume hint when start finds the engine stopped', async () => {
    tempRoot();
    const r = rig();
    await installService(r.sys.deps());
    r.sys.engineStatus = { ...r.sys.engineStatus, state: 'stopped', controls: ['resume'] };
    r.sys.engineAnswers = false;
    r.sys.calls.length = 0;
    r.deps.service = () =>
      r.sys.deps({
        sleep: () => {
          r.sys.engineAnswers = true;
          return Promise.resolve();
        },
      });
    assert.equal(await runCli(['start'], r.deps), EXIT.ok);
    assert.match(r.out(), /Friday engine: stopped/);
    assert.match(r.out(), /Run friday resume to start work again\./);
    assert.ok(r.sys.calls.some((c) => c.args[0] === 'bootstrap' || c.args[0] === 'kickstart'));
  });
});

describe('pause and stop against a running engine', () => {
  afterEach(restoreRoot);

  it('pauses without ending the run, stops it into needs feedback, and stays stopped after a restart', async () => {
    const api = await testApi();
    try {
      const task = api.reviews(1);
      api.queue.wake();
      for (let i = 0; i < 200 && api.launcher.requests.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
      assert.equal(api.launcher.requests[0]?.task.handle, task.handle);
      const r = rig({ socketPath: api.socketPath });

      assert.equal(await runCli(['pause'], r.deps), EXIT.ok);
      assert.match(r.out(), /Friday engine: paused/);
      assert.equal(api.launcher.requests[0]?.signal.aborted, false);
      const mid = rig({ socketPath: api.socketPath });
      await runCli(['status'], mid.deps);
      assert.match(mid.out(), /Running agents: Mac 1/);
      api.reviews(2);
      api.queue.wake();
      await new Promise((res) => setTimeout(res, 50));
      assert.equal(api.launcher.requests.length, 1);

      assert.equal(await runCli(['stop'], r.deps), EXIT.ok);
      assert.equal(api.store.tasks.get(task.handle).status, 'needs feedback');
      assert.equal(api.launcher.requests[0]?.signal.reason, 'stop');
      assert.match(api.store.tasks.get(task.handle).notes, /Stopped by Mike\./);

      const after = rig({ socketPath: api.socketPath });
      assert.equal(await runCli(['status'], after.deps), EXIT.ok);
      assert.match(after.out(), /Friday engine: stopped/);
      assert.match(after.out(), /Controls: resume/);

      const restarted = new EngineControls({
        store: api.store,
        queue: api.queue,
        clock: api.clock,
        log: createLogger({ name: 'test', sink: () => undefined }),
      });
      assert.equal(restarted.view().state, 'stopped');
    } finally {
      await api.close();
    }
  });
});
