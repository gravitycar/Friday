import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { EngineApiError, EngineClient, EngineUnreachableError } from '../src/api/client.js';
import { ApiSocketInUseError, UNEXPECTED_MESSAGE } from '../src/api/errors.js';
import { ApiServer, type Handlers } from '../src/api/server.js';
import { createLogger } from '../src/log.js';
import { apiSocketPath } from '../src/paths.js';
import { restoreRoot, tempRoot } from './support/temp-root.js';

afterEach(restoreRoot);

const STATUS = {
  api_version: 1,
  engine_version: '0.0.0',
  state: 'running',
  usage_paused_until: null,
  controls: ['pause', 'stop'],
  running: { mac: 0, bartleby: 0 },
  needs_me_count: 0,
};

function lines(): { out: Record<string, unknown>[]; log: ReturnType<typeof createLogger> } {
  const out: Record<string, unknown>[] = [];
  const log = createLogger({
    name: 'test',
    level: 'debug',
    sink: (l) => out.push(JSON.parse(l) as Record<string, unknown>),
  });
  return { out, log };
}

function handlers(over: Partial<Handlers> = {}): Handlers {
  const missing = (): Promise<never> => Promise.reject(new Error('not used'));
  const names = [
    'engine.status',
    'engine.pause',
    'engine.resume',
    'engine.stop',
    'tasks.needsMe',
    'tasks.handled',
    'tasks.get',
    'tasks.done',
    'tasks.dismiss',
    'tasks.approve',
    'tasks.resumeCommand',
    'jobs.list',
    'jobs.checkField',
    'jobs.setField',
    'settings.get',
    'settings.set',
  ] as const;
  const base = Object.fromEntries(names.map((n) => [n, missing])) as unknown as Handlers;
  return { ...base, 'engine.status': () => Promise.resolve(STATUS) as never, ...over };
}

const request = (rid: string): string => `${JSON.stringify({ v: 1, rid, method: 'engine.status', params: {} })}\n`;

function readLines(socket: net.Socket, count: number): Promise<Record<string, unknown>[]> {
  return new Promise((resolve, reject) => {
    let buf = '';
    const got: Record<string, unknown>[] = [];
    socket.on('error', reject);
    socket.on('data', (d: Buffer) => {
      buf += d.toString('utf8');
      let nl = buf.indexOf('\n');
      while (nl >= 0) {
        got.push(JSON.parse(buf.slice(0, nl)) as Record<string, unknown>);
        buf = buf.slice(nl + 1);
        nl = buf.indexOf('\n');
      }
      if (got.length >= count) resolve(got);
    });
  });
}

const connect = (p: string): Promise<net.Socket> =>
  new Promise((resolve, reject) => {
    const s = net.createConnection({ path: p });
    s.once('connect', () => resolve(s));
    s.once('error', reject);
  });

async function started(over: Partial<Handlers> = {}): Promise<{
  server: ApiServer;
  out: Record<string, unknown>[];
}> {
  tempRoot();
  const { out, log } = lines();
  const server = new ApiServer({ handlers: handlers(over), log });
  await server.start();
  return { server, out };
}

describe('ApiServer socket lifecycle', () => {
  it('creates the socket as 0600 inside a 0700 folder, tightening a wider folder', async () => {
    const root = tempRoot();
    const dir = path.join(root, 'app-support');
    fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
    fs.chmodSync(dir, 0o755);
    const server = new ApiServer({ handlers: handlers(), log: lines().log });
    await server.start();
    try {
      assert.equal(fs.statSync(server.socketPath).mode & 0o777, 0o600);
      assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
      assert.ok(fs.statSync(server.socketPath).isSocket());
    } finally {
      await server.stop();
    }
  });

  it('removes a stale socket left by a crashed engine and starts', async () => {
    const root = tempRoot();
    const sock = apiSocketPath();
    fs.mkdirSync(path.dirname(sock), { recursive: true });
    const moved = path.join(root, 'stale.sock');
    const old = net.createServer();
    await new Promise<void>((r) => old.listen(sock, r));
    fs.renameSync(sock, moved);
    await new Promise<void>((r) => old.close(() => r()));
    fs.renameSync(moved, sock);
    assert.ok(fs.lstatSync(sock).isSocket());
    const server = new ApiServer({ handlers: handlers(), log: lines().log });
    await server.start();
    try {
      const client = new EngineClient({ socketPath: sock });
      assert.equal((await client.call('engine.status', {})).state, 'running');
      await client.close();
    } finally {
      await server.stop();
    }
  });

  it('refuses a socket that another process is serving and leaves it working', async () => {
    const { server } = await started();
    try {
      const second = new ApiServer({ handlers: handlers(), log: lines().log });
      await assert.rejects(
        second.start(),
        (e) => e instanceof ApiSocketInUseError && /another process/.test(e.message),
      );
      const client = new EngineClient({ socketPath: server.socketPath });
      assert.equal((await client.call('engine.status', {})).api_version, 1);
      await client.close();
    } finally {
      await server.stop();
    }
  });

  it('refuses a path that is not a socket and leaves the file untouched', async () => {
    tempRoot();
    const sock = apiSocketPath();
    fs.mkdirSync(path.dirname(sock), { recursive: true });
    fs.writeFileSync(sock, 'precious');
    const server = new ApiServer({ handlers: handlers(), log: lines().log });
    await assert.rejects(server.start(), (e) => e instanceof ApiSocketInUseError && /not a socket/.test(e.message));
    assert.equal(fs.readFileSync(sock, 'utf8'), 'precious');
  });

  it('removes the socket on stop and the next call finds the engine unreachable', async () => {
    const { server } = await started();
    const client = new EngineClient({ socketPath: server.socketPath, timeoutMs: 2_000 });
    await client.call('engine.status', {});
    assert.equal(server.connections(), 1);
    await server.stop();
    await server.stop();
    assert.equal(fs.existsSync(server.socketPath), false);
    for (let i = 0; i < 50 && server.connections() > 0; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(server.connections(), 0);
    await assert.rejects(client.call('engine.status', {}), EngineUnreachableError);
    await client.close();
  });
});

describe('ApiServer connection handling', () => {
  it('answers a bad line with bad_request and rid null, then serves the next request', async () => {
    const { server } = await started();
    const socket = await connect(server.socketPath);
    try {
      const reply = readLines(socket, 2);
      socket.write(`not json\n${request('r-2')}`);
      const [bad, good] = await reply;
      assert.equal(bad?.['ok'], false);
      assert.equal(bad?.['rid'], null);
      assert.equal((bad?.['error'] as { code: string }).code, 'bad_request');
      assert.equal(good?.['ok'], true);
      assert.equal(good?.['rid'], 'r-2');
    } finally {
      socket.destroy();
      await server.stop();
    }
  });

  it('answers requests in the order they were written even when the first is slow', async () => {
    let n = 0;
    const { server } = await started({
      'engine.status': async () => {
        if (n++ === 0) await new Promise((r) => setTimeout(r, 60));
        return STATUS as never;
      },
    });
    const socket = await connect(server.socketPath);
    try {
      const reply = readLines(socket, 3);
      socket.write(request('a') + request('b') + request('c'));
      const got = await reply;
      assert.deepEqual(
        got.map((g) => g['rid']),
        ['a', 'b', 'c'],
      );
    } finally {
      socket.destroy();
      await server.stop();
    }
  });

  it('answers an oversized request with one bad_request and closes the connection', async () => {
    const { server } = await started();
    const socket = await connect(server.socketPath);
    try {
      const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
      const reply = readLines(socket, 1);
      socket.on('error', () => undefined);
      socket.write(Buffer.alloc(5 * 1024 * 1024, 0x61));
      const [only] = await reply;
      assert.equal(only?.['rid'], null);
      assert.equal((only?.['error'] as { code: string }).code, 'bad_request');
      assert.match((only?.['error'] as { message: string }).message, /4 MiB/);
      await closed;
    } finally {
      socket.destroy();
      await server.stop();
    }
  });

  it('answers engine_error and logs when a handler answers outside the contract', async () => {
    const { server, out } = await started({ 'engine.status': () => Promise.resolve({} as never) });
    const client = new EngineClient({ socketPath: server.socketPath });
    try {
      await assert.rejects(
        client.call('engine.status', {}),
        (e) => e instanceof EngineApiError && e.error.code === 'engine_error',
      );
      assert.ok(out.some((l) => l['level'] === 'error' && /outside the contract/.test(String(l['msg']))));
    } finally {
      await client.close();
      await server.stop();
    }
  });

  it('answers an unexpected throw with fixed text that leaks nothing from the error', async () => {
    const { server, out } = await started({
      'engine.status': () => Promise.reject(new Error('row 42 broke')),
    });
    const client = new EngineClient({ socketPath: server.socketPath });
    try {
      await assert.rejects(client.call('engine.status', {}), (e) => {
        assert.ok(e instanceof EngineApiError);
        assert.equal(e.error.code, 'engine_error');
        assert.equal(e.error.message, UNEXPECTED_MESSAGE);
        assert.doesNotMatch(e.error.message, /42/);
        return true;
      });
      assert.ok(out.some((l) => l['level'] === 'error' && JSON.stringify(l).includes('row 42 broke')));
    } finally {
      await client.close();
      await server.stop();
    }
  });

  it('keeps serving other connections when one client disconnects mid-message', async () => {
    const { server, out } = await started();
    const rude = await connect(server.socketPath);
    rude.end('{"v":1,"rid":"x"');
    await new Promise((r) => setTimeout(r, 50));
    const client = new EngineClient({ socketPath: server.socketPath });
    try {
      assert.equal((await client.call('engine.status', {})).state, 'running');
      assert.ok(out.some((l) => l['level'] === 'warn' && /mid-message/.test(String(l['msg']))));
    } finally {
      await client.close();
      await server.stop();
    }
  });
});
