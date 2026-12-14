import { ActionRefusal } from './errors.js';

export type RawRequest = Readonly<Record<string, unknown>>;

export function str(raw: RawRequest, key: string, opts: { max: number; pattern?: RegExp }): string {
  const v = raw[key];
  if (typeof v !== 'string' || v.trim() === '') throw new ActionRefusal(`${key} must be a non-empty string`);
  if (v.length > opts.max) throw new ActionRefusal(`${key} must be at most ${opts.max} characters`);
  if (opts.pattern && !opts.pattern.test(v)) throw new ActionRefusal(`${key} is not in the expected format`);
  return v;
}

export function optStr(raw: RawRequest, key: string, opts: { max: number; pattern?: RegExp }): string | undefined {
  return raw[key] === undefined ? undefined : str(raw, key, opts);
}

export function int(raw: RawRequest, key: string, opts: { min: number }): number {
  const v = raw[key];
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < opts.min) {
    throw new ActionRefusal(`${key} must be a whole number of at least ${opts.min}`);
  }
  return v;
}

export function optInt(raw: RawRequest, key: string, opts: { min: number }): number | undefined {
  return raw[key] === undefined ? undefined : int(raw, key, opts);
}

export function noExtraKeys(raw: RawRequest, allowed: readonly string[]): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) throw new ActionRefusal(`${key} is not a field of ${String(raw['action'])}`);
  }
}
