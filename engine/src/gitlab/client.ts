import { KeychainTokenStore, type TokenStore } from '../credentials/tokens.js';
import { redactString, type Logger } from '../log.js';
import {
  GitLabAuthError,
  GitLabForbiddenError,
  GitLabHttpError,
  GitLabNotFoundError,
  GitLabPaginationError,
  GitLabRateLimitedError,
  GitLabResponseError,
} from './errors.js';
import { RateGate, retryAfterMs } from './rate-gate.js';
import {
  HttpsGitLabTransport,
  splitApiPath,
  type GitLabTransport,
  type HttpMethod,
  type TransportResponse,
} from './transport.js';
import { assertWriteAllowed } from './write-guard.js';

export type Query = Record<string, string | number | boolean | undefined>;

export interface CallOptions {
  signal?: AbortSignal;
}

export interface GitLabReader {
  get<T>(apiPath: string, query?: Query, opts?: CallOptions): Promise<T>;
  getAll<T>(apiPath: string, query?: Query, opts?: CallOptions & { maxPages?: number }): Promise<T[]>;
  getText(apiPath: string, query?: Query, opts?: CallOptions): Promise<string>;
}

export interface GitLabClientOptions {
  transport: GitLabTransport;
  logger?: Logger;
  gate?: RateGate;
  maxRateLimitRetries?: number;
}

const DEFAULT_MAX_PAGES = 50;

function excerpt(body: string, token?: string): string {
  const masked = token === undefined || token === '' ? body : body.split(token).join('[redacted]');
  return redactString(masked).replace(/\s+/g, ' ').trim().slice(0, 200);
}

export class GitLabClient implements GitLabReader {
  private readonly transport: GitLabTransport;
  private readonly logger: Logger | undefined;
  private readonly gate: RateGate;
  private readonly maxRetries: number;

  constructor(opts: GitLabClientOptions) {
    this.transport = opts.transport;
    this.logger = opts.logger;
    this.gate = opts.gate ?? new RateGate();
    this.maxRetries = opts.maxRateLimitRetries ?? 3;
  }

  async get<T>(apiPath: string, query?: Query, opts?: CallOptions): Promise<T> {
    const res = await this.call('GET', apiPath, query, undefined, 'json', opts?.signal);
    return parseJson<T>(res, 'GET', apiPath, this.transport.knownToken?.());
  }

  async getText(apiPath: string, query?: Query, opts?: CallOptions): Promise<string> {
    const res = await this.call('GET', apiPath, query, undefined, 'text', opts?.signal);
    return res.body;
  }

  async getAll<T>(apiPath: string, query?: Query, opts?: CallOptions & { maxPages?: number }): Promise<T[]> {
    const maxPages = opts?.maxPages ?? DEFAULT_MAX_PAGES;
    const out: T[] = [];
    let page = 1;
    for (;;) {
      if (page > maxPages) throw new GitLabPaginationError(apiPath, maxPages);
      const res = await this.call('GET', apiPath, { ...query, per_page: 100, page }, undefined, 'json', opts?.signal);
      const items = parseJson<unknown>(res, 'GET', apiPath, this.transport.knownToken?.());
      if (!Array.isArray(items)) throw new GitLabResponseError(`GitLab GET ${apiPath} page ${page} is not a list`);
      out.push(...(items as T[]));
      const next = res.headers['x-next-page'];
      if (next === undefined || next === '') return out;
      page = Number(next);
      if (!Number.isInteger(page) || page < 1) {
        throw new GitLabResponseError(`GitLab GET ${apiPath} sent an invalid next page "${next}"`);
      }
    }
  }

  async write<T>(method: 'POST' | 'PUT', apiPath: string, body?: Record<string, unknown>, query?: Query): Promise<T> {
    const res = await this.call(method, apiPath, query, body, 'json');
    return parseJson<T>(res, method, apiPath, this.transport.knownToken?.());
  }

  reader(): GitLabReader {
    return Object.freeze({
      get: <T>(p: string, q?: Query, o?: CallOptions) => this.get<T>(p, q, o),
      getAll: <T>(p: string, q?: Query, o?: CallOptions & { maxPages?: number }) => this.getAll<T>(p, q, o),
      getText: (p: string, q?: Query, o?: CallOptions) => this.getText(p, q, o),
    });
  }

  private async call(
    method: HttpMethod,
    apiPath: string,
    extra: Query | undefined,
    body: Record<string, unknown> | undefined,
    accept: 'json' | 'text',
    signal?: AbortSignal,
  ): Promise<TransportResponse> {
    const split = splitApiPath(apiPath);
    const query = [...split.query];
    for (const [k, v] of Object.entries(extra ?? {})) {
      if (v !== undefined) query.push([k, String(v)]);
    }
    if (method !== 'GET') {
      const qs = new URLSearchParams(query).toString();
      assertWriteAllowed(method, qs ? `${split.path}?${qs}` : split.path, body);
    }
    for (let attempt = 0; ; attempt++) {
      await this.gate.wait(signal);
      const started = Date.now();
      const res = await this.transport.send({ method, path: split.path, query, body, accept, signal });
      this.logger?.debug('gitlab call', { method, path: split.path, status: res.status, ms: Date.now() - started });
      if (res.status === 429) {
        this.gate.blockFor(retryAfterMs(res.headers['retry-after'], this.gate.currentTime()));
        this.logger?.warn('gitlab rate limited', { method, path: split.path });
        if (attempt >= this.maxRetries) {
          throw new GitLabRateLimitedError(new Date(this.gate.blockedUntil() ?? this.gate.currentTime()));
        }
        continue;
      }
      if (res.status >= 200 && res.status < 300) return res;
      if (res.status === 401) throw new GitLabAuthError(method, split.path);
      if (res.status === 403)
        throw new GitLabForbiddenError(
          res.status,
          method,
          split.path,
          excerpt(res.body, this.transport.knownToken?.()),
        );
      if (res.status === 404)
        throw new GitLabNotFoundError(res.status, method, split.path, excerpt(res.body, this.transport.knownToken?.()));
      throw new GitLabHttpError(res.status, method, split.path, excerpt(res.body, this.transport.knownToken?.()));
    }
  }
}

function parseJson<T>(res: TransportResponse, method: string, apiPath: string, token?: string): T {
  if (res.status === 204 || res.body.trim() === '') return null as T;
  try {
    return JSON.parse(res.body) as T;
  } catch {
    throw new GitLabResponseError(
      `GitLab ${method} ${apiPath} returned ${res.status} with a body that is not JSON: ${excerpt(res.body, token)}`,
    );
  }
}

export function createGitLabClient(opts: { tokens?: TokenStore; logger?: Logger } = {}): GitLabClient {
  const tokens = opts.tokens ?? new KeychainTokenStore();
  return new GitLabClient({ transport: new HttpsGitLabTransport({ tokens }), logger: opts.logger });
}
