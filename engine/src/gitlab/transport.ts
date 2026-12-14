import type { TokenStore } from '../credentials/tokens.js';
import { GitLabNetworkError, GitLabResponseError, InvalidApiPathError } from './errors.js';
import { assertWriteAllowed } from './write-guard.js';

export type HttpMethod = 'GET' | 'POST' | 'PUT';

export interface TransportRequest {
  method: HttpMethod;
  path: string;
  query: [string, string][];
  body?: unknown;
  accept: 'json' | 'text';
  signal?: AbortSignal;
}

export interface TransportResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface GitLabTransport {
  send(req: TransportRequest): Promise<TransportResponse>;
  knownToken?(): string | undefined;
}

export const GITLAB_API = 'https://gitlab.com/api/v4';

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;

function hasForbiddenChar(text: string): boolean {
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f || /[\s\\#]/.test(ch)) return true;
  }
  return false;
}

export function splitApiPath(input: string): { path: string; query: [string, string][] } {
  if (input === '') throw new InvalidApiPathError(input, 'the path is empty');
  if (hasForbiddenChar(input)) {
    throw new InvalidApiPathError(input, 'it has whitespace, a backslash, a fragment or a control character');
  }
  const at = input.indexOf('?');
  const path = at < 0 ? input : input.slice(0, at);
  const queryText = at < 0 ? '' : input.slice(at + 1);
  if (path === '') throw new InvalidApiPathError(input, 'the path is empty');
  if (path.startsWith('/')) throw new InvalidApiPathError(input, 'it starts with a slash');
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(path)) throw new InvalidApiPathError(input, 'it has a scheme');
  if (path.includes('//')) throw new InvalidApiPathError(input, 'it has an empty segment');
  for (const segment of path.split('/')) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      throw new InvalidApiPathError(input, 'it has a malformed escape');
    }
    if (decoded === '.' || decoded === '..') throw new InvalidApiPathError(input, 'it has a dot segment');
  }
  const query: [string, string][] = [];
  if (queryText !== '') {
    for (const pair of queryText.split('&')) {
      if (pair === '') continue;
      const eq = pair.indexOf('=');
      const rawKey = eq < 0 ? pair : pair.slice(0, eq);
      const rawValue = eq < 0 ? '' : pair.slice(eq + 1);
      try {
        query.push([decodeURIComponent(rawKey), decodeURIComponent(rawValue)]);
      } catch {
        throw new InvalidApiPathError(input, 'it has a malformed escape in the query');
      }
    }
  }
  return { path, query };
}

export function checkBaseUrl(baseUrl: string): URL {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error(`Base URL "${baseUrl}" is not a valid URL`);
  }
  const local = url.protocol === 'http:' && url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !local) {
    throw new Error(`Base URL must be https (or http on 127.0.0.1), got "${baseUrl}"`);
  }
  return url;
}

export async function readCappedText(res: Response, maxBytes: number, what: string): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new GitLabResponseError(`${what} response is larger than ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export interface HttpsGitLabTransportOptions {
  tokens: TokenStore;
  baseUrl?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  fetch?: typeof fetch;
}

export class HttpsGitLabTransport implements GitLabTransport {
  private readonly tokens: TokenStore;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly fetchFn: typeof fetch;
  private cached: string | undefined;

  constructor(opts: HttpsGitLabTransportOptions) {
    this.baseUrl = checkBaseUrl(opts.baseUrl ?? GITLAB_API)
      .toString()
      .replace(/\/+$/, '');
    this.tokens = opts.tokens;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxBytes = opts.maxResponseBytes ?? DEFAULT_MAX_BYTES;
    this.fetchFn = opts.fetch ?? fetch;
  }

  knownToken(): string | undefined {
    return this.cached;
  }

  async send(req: TransportRequest): Promise<TransportResponse> {
    if (req.method !== 'GET') {
      const qs = new URLSearchParams(req.query).toString();
      assertWriteAllowed(req.method, qs ? `${req.path}?${qs}` : req.path, req.body);
    }
    this.cached ??= await this.tokens.read('gitlab');
    const first = await this.once(req, this.cached);
    if (first.status !== 401) return first;
    const fresh = await this.tokens.read('gitlab');
    if (fresh === this.cached) return first;
    this.cached = fresh;
    return this.once(req, fresh);
  }

  private async once(req: TransportRequest, token: string): Promise<TransportResponse> {
    const url = new URL(`${this.baseUrl}/${req.path}`);
    for (const [k, v] of req.query) url.searchParams.append(k, v);
    const headers: Record<string, string> = {
      'PRIVATE-TOKEN': token,
      Accept: req.accept === 'json' ? 'application/json' : 'text/plain',
    };
    if (req.body !== undefined) headers['Content-Type'] = 'application/json';
    const signals = [AbortSignal.timeout(this.timeoutMs)];
    if (req.signal) signals.push(req.signal);
    let res: Response;
    try {
      res = await this.fetchFn(url, {
        method: req.method,
        headers,
        body: req.body === undefined ? undefined : JSON.stringify(req.body),
        redirect: 'error',
        signal: AbortSignal.any(signals),
      });
    } catch (e) {
      throw new GitLabNetworkError(req.method, req.path, describeFetchError(e));
    }
    let body: string;
    try {
      body = await readCappedText(res, this.maxBytes, `${req.method} ${req.path}`);
    } catch (e) {
      if (e instanceof GitLabResponseError) throw e;
      throw new GitLabNetworkError(req.method, req.path, describeFetchError(e));
    }
    const responseHeaders: Record<string, string> = {};
    res.headers.forEach((value, key) => {
      responseHeaders[key.toLowerCase()] = value;
    });
    return { status: res.status, headers: responseHeaders, body };
  }
}

export function describeFetchError(e: unknown): string {
  if (e instanceof Error) {
    const cause = e.cause instanceof Error ? `: ${e.cause.message}` : '';
    return `${e.name}: ${e.message}${cause}`;
  }
  return String(e);
}
