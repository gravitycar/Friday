import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { Logger } from '../log.js';
import { apiSocketPath, ensureDir } from '../paths.js';
import {
  type ApiRequest,
  type ApiResponse,
  API_VERSION,
  MAX_MESSAGE_BYTES,
  type MethodName,
  type ParamsOf,
  type ResultOf,
} from './contract.js';
import { ApiSocketInUseError, toApiError } from './errors.js';
import { encodeMessage, LineDecoder, MessageTooLargeError, TruncatedMessageError } from './framing.js';
import { checkResult, ContractViolation, parseRequest, violationResponse } from './validate.js';

export interface CallContext {
  request: ApiRequest;
}

export type Handler<M extends MethodName> = (params: ParamsOf<M>, call: CallContext) => Promise<ResultOf<M>>;
export type Handlers = { [M in MethodName]: Handler<M> };

export interface ApiServerOptions {
  handlers: Handlers;
  log: Logger;
  socketPath?: string;
  maxConnections?: number;
  drainMs?: number;
}

const PROBE_TIMEOUT_MS = 500;
const DEFAULT_MAX_CONNECTIONS = 32;
const DEFAULT_DRAIN_MS = 5_000;
const TOO_LARGE_ANSWER = 'The answer is too large to send. Narrow the date range or search.';

interface Connection {
  socket: net.Socket;
  chain: Promise<void>;
}

function probe(socketPath: string): Promise<'live' | 'stale'> {
  return new Promise((resolve) => {
    const socket = net.connect(socketPath);
    const timer = setTimeout(() => {
      socket.destroy();
      resolve('live');
    }, PROBE_TIMEOUT_MS);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.destroy();
      resolve('live');
    });
    socket.once('error', (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(err.code === 'ECONNREFUSED' || err.code === 'ENOENT' ? 'stale' : 'live');
    });
  });
}

export class ApiServer {
  readonly socketPath: string;
  private readonly handlers: Handlers;
  private readonly log: Logger;
  private readonly maxConnections: number;
  private readonly drainMs: number;
  private server: net.Server | null = null;
  private readonly open = new Set<Connection>();
  private stopping: Promise<void> | null = null;

  constructor(opts: ApiServerOptions) {
    this.handlers = opts.handlers;
    this.log = opts.log;
    this.socketPath = opts.socketPath ?? apiSocketPath();
    this.maxConnections = opts.maxConnections ?? DEFAULT_MAX_CONNECTIONS;
    this.drainMs = opts.drainMs ?? DEFAULT_DRAIN_MS;
  }

  connections(): number {
    return this.open.size;
  }

  async start(): Promise<void> {
    const dir = path.dirname(this.socketPath);
    ensureDir(dir);
    fs.chmodSync(dir, 0o700);
    await this.clearStale();
    const server = net.createServer((socket) => this.accept(socket));
    server.maxConnections = this.maxConnections;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.socketPath, () => {
        server.off('error', reject);
        resolve();
      });
    });
    server.on('error', (err) => this.log.error('api server error', { error: err }));
    fs.chmodSync(this.socketPath, 0o600);
    this.server = server;
    this.log.info('api listening', { path: this.socketPath });
  }

  stop(): Promise<void> {
    this.stopping ??= this.shutdown();
    return this.stopping;
  }

  private async clearStale(): Promise<void> {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(this.socketPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    if (!stat.isSocket()) {
      throw new ApiSocketInUseError(`${this.socketPath} exists and is not a socket`);
    }
    if ((await probe(this.socketPath)) === 'live') {
      throw new ApiSocketInUseError(`another process is serving ${this.socketPath}`);
    }
    fs.unlinkSync(this.socketPath);
  }

  private async shutdown(): Promise<void> {
    const server = this.server;
    this.server = null;
    const closed = server === null ? Promise.resolve() : new Promise<void>((resolve) => server.close(() => resolve()));
    const drain = Promise.all([...this.open].map((c) => c.chain));
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.drainMs);
      timer.unref();
    });
    try {
      await Promise.race([drain, timeout]);
    } finally {
      clearTimeout(timer);
    }
    for (const c of this.open) c.socket.destroy();
    await closed;
    try {
      fs.unlinkSync(this.socketPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    this.log.info('api stopped');
  }

  private accept(socket: net.Socket): void {
    const conn: Connection = { socket, chain: Promise.resolve() };
    this.open.add(conn);
    const decoder = new LineDecoder(MAX_MESSAGE_BYTES);
    const send = (response: ApiResponse): void => {
      if (socket.destroyed || !socket.writable) return;
      socket.write(encodeMessage(response));
    };
    socket.on('data', (chunk: Buffer) => {
      let lines: string[];
      try {
        lines = decoder.push(chunk);
      } catch (err) {
        if (err instanceof MessageTooLargeError) {
          send({
            v: API_VERSION,
            rid: null,
            ok: false,
            error: { code: 'bad_request', message: 'The request is larger than 4 MiB.', field: null },
          });
          socket.end();
          return;
        }
        throw err;
      }
      for (const line of lines) {
        conn.chain = conn.chain
          .then(() => this.handleLine(line, send))
          .catch((err: unknown) => this.log.error('api connection failed', { error: err }));
      }
    });
    socket.on('end', () => {
      try {
        decoder.end();
      } catch (err) {
        if (err instanceof TruncatedMessageError) this.log.warn('api client closed mid-message');
        else throw err;
      }
    });
    socket.on('error', (err) => {
      this.log.debug('api socket error', { error: err });
      socket.destroy();
    });
    socket.on('close', () => {
      this.open.delete(conn);
    });
  }

  private async handleLine(line: string, send: (r: ApiResponse) => void): Promise<void> {
    let request: ApiRequest;
    try {
      request = parseRequest(line);
    } catch (err) {
      if (err instanceof ContractViolation) {
        send(violationResponse(err));
        return;
      }
      throw err;
    }
    let response: ApiResponse;
    try {
      const handler = this.handlers[request.method] as Handler<MethodName>;
      const result = await handler(request.params, { request });
      try {
        checkResult(request.method, result);
      } catch (err) {
        if (!(err instanceof ContractViolation)) throw err;
        this.log.error('handler answered outside the contract', { method: request.method, message: err.message });
        send({
          v: API_VERSION,
          rid: request.rid,
          ok: false,
          error: toApiError(new Error(err.message), this.log),
        });
        return;
      }
      response = { v: API_VERSION, rid: request.rid, ok: true, result: result };
    } catch (err) {
      send({ v: API_VERSION, rid: request.rid, ok: false, error: toApiError(err, this.log) });
      return;
    }
    try {
      send(response);
    } catch (err) {
      if (!(err instanceof MessageTooLargeError)) throw err;
      send({
        v: API_VERSION,
        rid: request.rid,
        ok: false,
        error: { code: 'engine_error', message: TOO_LARGE_ANSWER, field: null },
      });
    }
  }
}
