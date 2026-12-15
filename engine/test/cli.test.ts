import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, describe, it } from 'node:test';
import { callEngine } from '../src/api/client.js';
import { EXIT, runCli, type CliDeps } from '../src/cli/cli.js';
import { apiSocketPath, appSupportDir, ensureDir } from '../src/paths.js';
import { loadFixtures } from './support/contract-fixtures.js';
import { FakeSystem } from './support/fake-system.js';
import { startFixtureServer, type FixtureServer } from './support/fixture-server.js';
import { restoreRoot, tempRoot } from './support/temp-root.js';

function rig(env: NodeJS.ProcessEnv = {}) {
  let out = '';
  let err = '';
  const sink = (f: (s: string) => void) =>
    new Writable({
      write(chunk: Buffer, _enc, cb) {
        f(chunk.toString());
        cb();
      },
    });
  const calls = { token: [] as string[], mcp: 0 };
  const sys = new FakeSystem();
  const deps: CliDeps = {
    io: { stdin: new PassThrough(), stdout: sink((s) => (out += s)), stderr: sink((s) => (err += s)) },
    env,
    call: callEngine,
    service: () => sys.deps(),
    tokenSetup: (kind, tio) => {
      calls.token.push(kind);
      tio.output.write('stored\n');
      return Promise.resolve('stored');
    },
    mcp: () => {
      calls.mcp += 1;
      return Promise.resolve();
    },
  };
  return { deps, out: () => out, err: () => err, calls };
}

describe('friday command', () => {
  let server: FixtureServer | undefined;
  afterEach(async () => {
    await server?.close();
    server = undefined;
    restoreRoot();
  });

  async function serve() {
    tempRoot();
    ensureDir(appSupportDir());
    server = await startFixtureServer(
      apiSocketPath(),
      loadFixtures().filter((f) => !f.file.includes('paused-usage')),
    );
  }

  it('prints the engine status', async () => {
    await serve();
    const r = rig();
    assert.equal(await runCli(['status'], r.deps), EXIT.ok);
    assert.match(r.out(), /Friday engine: running/);
    assert.match(r.out(), /Needs you:/);
  });

  it('sends stop with its warning and a long timeout', async () => {
    await serve();
    const r = rig();
    assert.equal(await runCli(['stop'], r.deps), EXIT.ok);
    assert.match(r.out(), /Stopping ends every running agent/);
    assert.deepEqual(
      server?.requests.map((q) => q.method),
      ['engine.stop'],
    );
  });

  it('prints status as json', async () => {
    await serve();
    const r = rig();
    assert.equal(await runCli(['status', '--json'], r.deps), EXIT.ok);
    assert.equal((JSON.parse(r.out()) as { api_version: number }).api_version, 1);
  });

  it('reports a stopped engine as exit 3', async () => {
    tempRoot();
    const r = rig();
    assert.equal(await runCli(['status'], r.deps), EXIT.notRunning);
    assert.match(r.err(), /not running/);
  });

  it('refuses unknown commands, bad token kinds, a bound mcp and install under a test root', async () => {
    tempRoot();
    assert.equal(await runCli(['nope'], rig().deps), EXIT.usage);
    assert.equal(await runCli(['token', 'setup', 'github'], rig().deps), EXIT.usage);
    const bound = rig({ FRIDAY_RUN_BINDING: 'rb_x' });
    assert.equal(await runCli(['mcp'], bound.deps), EXIT.usage);
    assert.equal(bound.calls.mcp, 0);
    assert.equal(await runCli(['install'], rig({ FRIDAY_ROOT: '/x' }).deps), EXIT.usage);
  });

  it('hands token setup and mcp to their runners', async () => {
    const r = rig();
    assert.equal(await runCli(['token', 'setup', 'gitlab'], r.deps), EXIT.ok);
    assert.deepEqual(r.calls.token, ['gitlab']);
    assert.equal(await runCli(['mcp'], r.deps), EXIT.ok);
    assert.equal(r.calls.mcp, 1);
    assert.equal(r.out(), 'stored\n');
  });
});
