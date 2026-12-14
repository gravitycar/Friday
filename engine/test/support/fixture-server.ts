import assert from 'node:assert/strict';
import net from 'node:net';
import { encodeMessage, LineDecoder } from '../../src/api/framing.js';
import type { ApiRequest, ApiResponse } from '../../src/api/contract.js';
import type { Fixture } from './contract-fixtures.js';

export interface FixtureServer {
  close(): Promise<void>;
  requests: ApiRequest[];
  openConnections(): number;
}

function matches(fixture: Fixture, request: ApiRequest): boolean {
  if (!fixture.request) return false;
  const expected = fixture.request as ApiRequest;
  try {
    assert.deepEqual(
      { method: request.method, params: request.params },
      { method: expected.method, params: expected.params },
    );
    return true;
  } catch {
    return false;
  }
}

export function startFixtureServer(socketPath: string, fixtures: Fixture[]): Promise<FixtureServer> {
  const requests: ApiRequest[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    const decoder = new LineDecoder();
    socket.on('data', (chunk: Buffer) => {
      for (const line of decoder.push(chunk)) {
        const request = JSON.parse(line) as ApiRequest;
        requests.push(request);
        const fixture = fixtures.find((f) => matches(f, request));
        const response: ApiResponse = fixture
          ? { ...fixture.response, rid: request.rid }
          : {
              v: 1,
              rid: request.rid,
              ok: false,
              error: { code: 'engine_error', message: `no fixture for ${request.method}`, field: null },
            };
        socket.write(encodeMessage(response));
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      resolve({
        requests,
        openConnections: () => sockets.size,
        close: () =>
          new Promise<void>((done) => {
            for (const s of sockets) s.destroy();
            server.close(() => done());
          }),
      });
    });
  });
}
