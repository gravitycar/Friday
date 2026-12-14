import { GitLabRateLimitedError } from './errors.js';

export interface RateGateOptions {
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  maxInlineWaitMs?: number;
}

const DEFAULT_RETRY_AFTER_MS = 60_000;

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason as Error);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason as Error);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function retryAfterMs(header: string | undefined, now: number): number {
  if (header === undefined) return DEFAULT_RETRY_AFTER_MS;
  const text = header.trim();
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  const at = Date.parse(text);
  if (Number.isNaN(at)) return DEFAULT_RETRY_AFTER_MS;
  return Math.max(0, at - now);
}

export class RateGate {
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly maxInlineWaitMs: number;
  private until: number | null = null;

  constructor(opts: RateGateOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? defaultSleep;
    this.maxInlineWaitMs = opts.maxInlineWaitMs ?? 120_000;
  }

  currentTime(): number {
    return this.now();
  }

  blockFor(ms: number): void {
    const target = this.now() + ms;
    if (this.until === null || target > this.until) this.until = target;
  }

  blockedUntil(): number | null {
    return this.until;
  }

  async wait(signal?: AbortSignal): Promise<void> {
    for (;;) {
      const target = this.until;
      if (target === null) return;
      const remaining = target - this.now();
      if (remaining <= 0) {
        if (this.until === target) this.until = null;
        return;
      }
      if (remaining > this.maxInlineWaitMs) throw new GitLabRateLimitedError(new Date(target));
      await this.sleep(remaining, signal);
      if (this.until === target) {
        this.until = null;
        return;
      }
    }
  }
}
