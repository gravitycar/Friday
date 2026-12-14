import { GitLabClient } from '../../src/gitlab/client.js';
import { RateGate } from '../../src/gitlab/rate-gate.js';
import type { GitLabTransport, TransportRequest, TransportResponse } from '../../src/gitlab/transport.js';
import { assertWriteAllowed } from '../../src/gitlab/write-guard.js';

export interface FakeStatusReply {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
  text?: string;
}
export type FakeHandler = (req: TransportRequest) => unknown;

export class FakeRouteMissing extends Error {}

function isStatusReply(value: unknown): value is FakeStatusReply {
  return typeof value === 'object' && value !== null && 'status' in value && typeof value.status === 'number';
}

export class FakeGitLab implements GitLabTransport {
  readonly calls: TransportRequest[] = [];
  private readonly routes: [string, RegExp, FakeHandler][];

  constructor(
    routes: [string, FakeHandler][],
    private readonly opts: { unmatched?: 'throw' | 'empty'; pageSize?: number } = {},
  ) {
    this.routes = routes.map(([key, handler]) => {
      const space = key.indexOf(' ');
      return [key.slice(0, space), new RegExp(key.slice(space + 1)), handler];
    });
  }

  static reply(status: number, body?: unknown, headers?: Record<string, string>): FakeStatusReply {
    return { status, body, headers };
  }

  writes(): TransportRequest[] {
    return this.calls.filter((c) => c.method !== 'GET');
  }

  async send(req: TransportRequest): Promise<TransportResponse> {
    this.calls.push(req);
    if (req.method !== 'GET') {
      const qs = new URLSearchParams(req.query).toString();
      assertWriteAllowed(req.method, qs ? `${req.path}?${qs}` : req.path, req.body);
    }
    const route = this.routes.find(([m, re]) => m === req.method && re.test(req.path));
    if (!route) {
      if (this.opts.unmatched === 'empty') {
        return { status: 200, headers: {}, body: JSON.stringify(req.method === 'GET' ? [] : {}) };
      }
      throw new FakeRouteMissing(`No fake route for ${req.method} ${req.path}`);
    }
    const reply = await route[2](req);
    if (isStatusReply(reply)) {
      return {
        status: reply.status,
        headers: reply.headers ?? {},
        body: reply.text ?? (reply.body === undefined ? '' : JSON.stringify(reply.body)),
      };
    }
    if (typeof reply === 'string' && req.accept === 'text') return { status: 200, headers: {}, body: reply };
    if (Array.isArray(reply) && this.opts.pageSize !== undefined) {
      const page = Number(req.query.find(([k]) => k === 'page')?.[1] ?? '1');
      const size = this.opts.pageSize;
      const slice = reply.slice((page - 1) * size, page * size);
      const more = page * size < reply.length;
      return {
        status: 200,
        headers: more ? { 'x-next-page': String(page + 1) } : {},
        body: JSON.stringify(slice),
      };
    }
    return { status: 200, headers: {}, body: JSON.stringify(reply) };
  }
}

export function fakeClient(fake: FakeGitLab, opts: { gate?: RateGate } = {}): GitLabClient {
  const gate = opts.gate ?? new RateGate({ sleep: () => Promise.resolve() });
  return new GitLabClient({ transport: fake, gate });
}
