import type { UsageLimitSignal } from '../runs/stream.js';

export const USAGE_DEFAULT_PAUSE_MS = 60 * 60_000;

export function usagePauseUntil(signal: UsageLimitSignal, now: Date): Date {
  if (signal.resetsAt !== null && signal.resetsAt.getTime() > now.getTime()) return signal.resetsAt;
  return new Date(now.getTime() + USAGE_DEFAULT_PAUSE_MS);
}
