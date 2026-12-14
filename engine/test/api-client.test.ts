import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  EngineApiError,
  EngineClient,
  EngineProtocolError,
  EngineUnreachableError,
  callEngine,
} from '../src/api/client.js';
import { encodeMessage, LineDecoder } from '../src/api/framing.js';
import { apiSocketPath, ensureDir, appSupportDir } from '../src/paths.js';
import { loadFixtures } from './support/contract-fixtures.js';
import { startFixtureServer, type FixtureServer } from './support/fixture-server.js';
import { restoreRoot, tempRoot } from './support/temp-root.js';

const PARENT = 'tk_mc5ty2bn6kqw3zda';
const JOB_TASK = 'tk_pl4nqcxr7mzk3fwa';

function socketInTempRoot(): string {
  tempRoot();
  ensureDir(appSupportDir());
  return apiSocketPath();
}

function rawServer(socketPath: string, onLine: (line: string, socket: net.Socket) => void): Promise<net.Server> {
  const server = net.createServer((socket) => {
    const decoder = new LineDecoder();
    socket.on('error', () => undefined);
    socket.on('data', (chunk: Buffer) => decoder.push(chunk).forEach((l) => onLine(l, socket)));
  });
  return new Promise((resolve) => server.listen(socketPath, () => resolve(server)));
}

describe('engine client', () => {
  let fixture: FixtureServer | undefined;
  let raw: net.Server | undefined;
  afterEach(async () => {
    await fixture?.close();
    fixture = undefined;
    if (raw) await new Promise<void>((done) => raw?.close(() => done()));
    raw = undefined;
    restoreRoot();
  });

  it('returns the typed result of a call', async () => {
    const socket = socketInTempRoot();
    fixture = await startFixtureServer(socket, loadFixtures());
    const detail = await callEngine('tasks.get', { task: PARENT });
    assert.equal(detail.task.name, 'MR Comments ion!4702, review threads');
    assert.equal(detail.children.length, 1);
  });

  it('raises an api error for an engine refusal', async () => {
    const socket = socketInTempRoot();
    fixture = await startFixtureServer(socket, loadFixtures());
    await assert.rejects(
      callEngine('tasks.approve', { task: JOB_TASK }),
      (e: unknown) => e instanceof EngineApiError && e.error.code === 'not_allowed',
    );
  });

  it('reports an unreachable engine with the socket path', async () => {
    const socket = socketInTempRoot();
    await assert.rejects(
      callEngine('engine.status', {}),
      (e: unknown) => e instanceof EngineUnreachableError && e.message.includes(socket),
    );
  });

  it('reports an engine that never answers', async () => {
    const socket = socketInTempRoot();
    raw = await rawServer(socket, () => undefined);
    await assert.rejects(callEngine('engine.status', {}, { timeoutMs: 200 }), EngineUnreachableError);
  });

  it('recovers on the next call after a call times out', { timeout: 5000 }, async () => {
    const socket = socketInTempRoot();
    const status = loadFixtures().find((f) => f.file.endsWith('engine.status/running.json'));
    assert.ok(status);
    const sockets = new Set<net.Socket>();
    let connections = 0;
    const server = net.createServer((conn) => {
      connections += 1;
      const silent = connections === 1;
      sockets.add(conn);
      conn.on('close', () => sockets.delete(conn));
      conn.on('error', () => undefined);
      const decoder = new LineDecoder();
      conn.on('data', (chunk: Buffer) =>
        decoder.push(chunk).forEach((line) => {
          if (silent) return;
          const { rid } = JSON.parse(line) as { rid: string };
          conn.write(encodeMessage({ ...status.response, rid }));
        }),
      );
    });
    await new Promise<void>((resolve) => server.listen(socket, () => resolve()));
    const client = new EngineClient({ timeoutMs: 100 });
    try {
      const first = client.call('engine.status', {});
      const second = client.call('engine.status', {});
      await assert.rejects(first, EngineUnreachableError);
      assert.equal((await second).api_version, 1);
      await client.close();
      const deadline = Date.now() + 1000;
      while (sockets.size > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
      assert.equal(sockets.size, 0);
    } finally {
      sockets.forEach((conn) => conn.destroy());
      await new Promise<void>((done) => server.close(() => done()));
    }
  });

  it('refuses an answer carrying another rid', async () => {
    const socket = socketInTempRoot();
    const status = loadFixtures().find((f) => f.file.endsWith('engine.status/running.json'));
    assert.ok(status);
    raw = await rawServer(socket, (_line, s) => s.write(encodeMessage({ ...status.response, rid: 'other' })));
    await assert.rejects(callEngine('engine.status', {}), EngineProtocolError);
  });

  it('refuses a result that is off contract', async () => {
    const socket = socketInTempRoot();
    raw = await rawServer(socket, (line, s) => {
      const { rid } = JSON.parse(line) as { rid: string };
      s.write(encodeMessage({ v: 1, rid, ok: true, result: {} }));
    });
    await assert.rejects(callEngine('engine.status', {}), EngineProtocolError);
  });

  it('serializes calls made together on one client', async () => {
    const socket = socketInTempRoot();
    fixture = await startFixtureServer(socket, loadFixtures());
    const client = new EngineClient();
    const [a, b] = await Promise.all([client.call('engine.status', {}), client.call('tasks.needsMe', {})]);
    await client.close();
    assert.equal(a.api_version, 1);
    assert.ok(Array.isArray(b.items));
    assert.deepEqual(
      fixture.requests.map((r) => r.method),
      ['engine.status', 'tasks.needsMe'],
    );
  });

  it('closes the connection after a one-shot call', async () => {
    const socket = socketInTempRoot();
    fixture = await startFixtureServer(socket, loadFixtures());
    await callEngine('engine.status', {});
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(fixture.openConnections(), 0);
  });

  it('answers an unmatched request loudly', async () => {
    const socket = socketInTempRoot();
    fixture = await startFixtureServer(socket, loadFixtures());
    await assert.rejects(
      callEngine('tasks.get', { task: 'tk_aaaaaaaaaaaaaaaa' }),
      (e: unknown) => e instanceof EngineApiError && e.error.code === 'engine_error',
    );
    assert.ok(fs.existsSync(path.dirname(socket)));
  });
});
