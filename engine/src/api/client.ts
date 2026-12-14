import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { apiSocketPath } from '../paths.js';
import { type ApiError, type MethodName, type ParamsOf, type ResultOf } from './contract.js';
import { encodeMessage, LineDecoder } from './framing.js';
import { ContractViolation, parseResponse } from './validate.js';

export interface EngineClientOptions {
  socketPath?: string;
  timeoutMs?: number;
  binding?: string;
}

export class EngineUnreachableError extends Error {
  constructor(
    readonly socketPath: string,
    override readonly cause: unknown,
  ) {
    super(`The engine is not reachable at ${socketPath}: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
}

export class EngineApiError extends Error {
  constructor(readonly error: ApiError) {
    super(error.message);
  }
}

export class EngineProtocolError extends Error {}

const DEFAULT_TIMEOUT_MS = 10_000;

interface Pending {
  resolve(line: string): void;
  reject(error: Error): void;
}

export class EngineClient {
  private readonly socketPath: string;
  private readonly timeoutMs: number;
  private readonly binding: string | undefined;
  private socket: net.Socket | undefined;
  private connecting: Promise<net.Socket> | undefined;
  private pending: Pending | undefined;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(opts: EngineClientOptions = {}) {
    this.socketPath = opts.socketPath ?? apiSocketPath();
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.binding = opts.binding;
  }

  call<M extends MethodName>(method: M, params: ParamsOf<M>): Promise<ResultOf<M>> {
    const run = this.chain.then(() => this.exchange(method, params));
    this.chain = run.catch(() => undefined);
    return run;
  }

  async close(): Promise<void> {
    await this.chain;
    const socket = this.socket;
    this.socket = undefined;
    this.connecting = undefined;
    if (!socket || socket.destroyed) return;
    await new Promise<void>((resolve) => {
      socket.once('close', () => resolve());
      socket.end();
      socket.destroy();
    });
  }

  private async exchange<M extends MethodName>(method: M, params: ParamsOf<M>): Promise<ResultOf<M>> {
    const rid = randomUUID();
    const socket = await this.connect();
    const line = await this.roundTrip(
      socket,
      encodeMessage({ v: 1, rid, method, params, ...(this.binding === undefined ? {} : { binding: this.binding }) }),
    );
    let response;
    try {
      response = parseResponse(line, method);
    } catch (e) {
      if (e instanceof ContractViolation)
        throw new EngineProtocolError(`Off-contract response to ${method}: ${e.message}`);
      throw e;
    }
    if (response.rid !== rid) {
      throw new EngineProtocolError(`Response to ${method} carried rid ${String(response.rid)}, expected ${rid}`);
    }
    if (!response.ok) throw new EngineApiError(response.error);
    return response.result as ResultOf<M>;
  }

  private connect(): Promise<net.Socket> {
    if (this.socket && !this.socket.destroyed) return Promise.resolve(this.socket);
    this.connecting ??= new Promise<net.Socket>((resolve, reject) => {
      const socket = net.createConnection({ path: this.socketPath });
      const fail = (cause: unknown): void => {
        socket.destroy();
        this.connecting = undefined;
        reject(new EngineUnreachableError(this.socketPath, cause));
      };
      const timer = setTimeout(() => fail(new Error(`no connection within ${this.timeoutMs} ms`)), this.timeoutMs);
      socket.once('error', (e) => {
        clearTimeout(timer);
        fail(e);
      });
      socket.once('connect', () => {
        clearTimeout(timer);
        socket.removeAllListeners('error');
        this.attach(socket);
        this.socket = socket;
        resolve(socket);
      });
    });
    return this.connecting;
  }

  private attach(socket: net.Socket): void {
    const decoder = new LineDecoder();
    const lines: string[] = [];
    const deliver = (): void => {
      const pending = this.pending;
      const next = lines.shift();
      if (pending && next !== undefined) {
        this.pending = undefined;
        pending.resolve(next);
      }
    };
    const abort = (error: Error): void => {
      if (this.socket !== socket) {
        socket.destroy();
        return;
      }
      const pending = this.pending;
      this.pending = undefined;
      this.socket = undefined;
      this.connecting = undefined;
      socket.destroy();
      pending?.reject(error);
    };
    socket.on('data', (chunk: Buffer) => {
      try {
        lines.push(...decoder.push(chunk));
      } catch (e) {
        abort(new EngineProtocolError((e as Error).message));
        return;
      }
      deliver();
    });
    socket.on('error', (e) => abort(new EngineProtocolError(`Connection error: ${e.message}`)));
    socket.on('close', () => abort(new EngineProtocolError('The engine closed the connection')));
  }

  private roundTrip(socket: net.Socket, text: string): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending = undefined;
        this.socket = undefined;
        this.connecting = undefined;
        socket.destroy();
        reject(new EngineUnreachableError(this.socketPath, new Error(`no answer within ${this.timeoutMs} ms`)));
      }, this.timeoutMs);
      this.pending = {
        resolve: (line) => {
          clearTimeout(timer);
          resolve(line);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
      socket.write(text);
    });
  }
}

export async function callEngine<M extends MethodName>(
  method: M,
  params: ParamsOf<M>,
  opts?: EngineClientOptions,
): Promise<ResultOf<M>> {
  const client = new EngineClient(opts);
  try {
    return await client.call(method, params);
  } finally {
    await client.close();
  }
}
