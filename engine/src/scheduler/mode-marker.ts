import type { JobMode } from '../api/contract.js';

export const LIVE_SUFFIX = ' live';

export function modeSuffix(mode: JobMode): string {
  return mode === 'live' ? LIVE_SUFFIX : '';
}

export function splitModeSuffix(text: string): { text: string; mode: JobMode } {
  return text.endsWith(LIVE_SUFFIX)
    ? { text: text.slice(0, -LIVE_SUFFIX.length), mode: 'live' }
    : { text, mode: 'dry-run' };
}
