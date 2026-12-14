import { KeychainTokenStore, type TokenStore } from '../credentials/tokens.js';
import { checkBaseUrl, describeFetchError, readCappedText } from '../gitlab/transport.js';

export const SHORTCUT_API = 'https://api.app.shortcut.com/api/v3';

export interface Story {
  id: number;
  name: string;
  description?: string;
  story_type: string;
  owner_ids: string[];
  group_id: string | null;
  workflow_state_id: number;
  iteration_id: number | null;
  epic_id: number | null;
  app_url: string;
  created_at: string;
  archived?: boolean;
  custom_fields?: { field_id: string; value: string; position?: number }[];
}

export interface ShortcutTransport {
  get(apiPath: string, query?: Record<string, string>, signal?: AbortSignal): Promise<unknown>;
}

export class ShortcutHttpError extends Error {
  constructor(
    readonly status: number,
    method: string,
    apiPath: string,
    excerpt: string,
  ) {
    super(`Shortcut ${method} ${apiPath} failed with ${status}: ${excerpt.slice(0, 200)}`);
    this.name = 'ShortcutHttpError';
  }
}

export class ShortcutNetworkError extends Error {
  constructor(apiPath: string, detail: string) {
    super(`Shortcut GET ${apiPath} did not complete: ${detail}`);
    this.name = 'ShortcutNetworkError';
  }
}

export interface HttpsShortcutTransportOptions {
  tokens: TokenStore;
  baseUrl?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

const MAX_BODY_BYTES = 16 * 1024 * 1024;

export class HttpsShortcutTransport implements ShortcutTransport {
  private readonly tokens: TokenStore;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(opts: HttpsShortcutTransportOptions) {
    this.baseUrl = checkBaseUrl(opts.baseUrl ?? SHORTCUT_API)
      .toString()
      .replace(/\/+$/, '');
    this.tokens = opts.tokens;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.fetchFn = opts.fetch ?? fetch;
  }

  async get(apiPath: string, query?: Record<string, string>, signal?: AbortSignal): Promise<unknown> {
    const token = await this.tokens.read('shortcut');
    const url = new URL(this.baseUrl + apiPath);
    for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, v);
    const signals = [AbortSignal.timeout(this.timeoutMs)];
    if (signal) signals.push(signal);
    let text: string;
    let status: number;
    try {
      const res = await this.fetchFn(url, {
        method: 'GET',
        headers: { 'Shortcut-Token': token, 'Content-Type': 'application/json' },
        redirect: 'error',
        signal: AbortSignal.any(signals),
      });
      status = res.status;
      text = await readCappedText(res, MAX_BODY_BYTES, `GET ${apiPath}`);
    } catch (e) {
      throw new ShortcutNetworkError(apiPath, describeFetchError(e));
    }
    if (status < 200 || status >= 300) throw new ShortcutHttpError(status, 'GET', apiPath, text);
    return JSON.parse(text) as unknown;
  }
}

export class Shortcut {
  constructor(readonly t: ShortcutTransport) {}

  async search(query: string, max = 400): Promise<Story[]> {
    const out: Story[] = [];
    let next: string | undefined;
    do {
      const q: Record<string, string> = { query, page_size: '25', detail: 'slim' };
      if (next) q['next'] = next;
      const page = (await this.t.get('/search/stories', q)) as { data: Story[]; next: string | null };
      out.push(...page.data);
      next = page.next ? (new URL(page.next, SHORTCUT_API).searchParams.get('next') ?? undefined) : undefined;
    } while (next && out.length < max);
    return out;
  }

  story(id: number): Promise<Story> {
    return this.t.get(`/stories/${id}`) as Promise<Story>;
  }

  async currentIterations(): Promise<Set<number>> {
    const iterations = (await this.t.get('/iterations')) as { id: number; status: string }[];
    return new Set(iterations.filter((i) => i.status === 'started').map((i) => i.id));
  }
}

export function createShortcut(opts: { tokens?: TokenStore } = {}): Shortcut {
  return new Shortcut(new HttpsShortcutTransport({ tokens: opts.tokens ?? new KeychainTokenStore() }));
}
