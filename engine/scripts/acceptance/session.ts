import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from '../../src/atomic-write.js';
import { appSupportDir, ensureDir } from '../../src/paths.js';
import type { RestoreRecord } from './live-scope.js';
import type { CheckResult } from './report.js';

export class UsageError extends Error {}

export interface Session {
  stamp: string;
  dir: string;
  probeBranch: string | null;
  probeMr: number | null;
  handles: { mac: string; bartleby: string; prepush: string };
  restore: RestoreRecord | null;
  resumeHeldAt: string | null;
  armedAt: string | null;
  results: CheckResult[];
}

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
const STAMP_RE = /^\d{12}$/;

export function newProbeHandle(): string {
  const bytes = randomBytes(16);
  let out = 'tk_';
  for (const b of bytes) out += BASE32[b % 32];
  return out;
}

export function sessionsRoot(): string {
  return path.join(appSupportDir(), 'acceptance');
}

export function stampOf(d: Date): string {
  return d.toISOString().replace(/[-:T]/g, '').slice(0, 12);
}

function fresh(stamp: string, dir: string): Session {
  return {
    stamp,
    dir,
    probeBranch: null,
    probeMr: null,
    handles: { mac: newProbeHandle(), bartleby: newProbeHandle(), prepush: newProbeHandle() },
    restore: null,
    resumeHeldAt: null,
    armedAt: null,
    results: [],
  };
}

export async function saveSession(s: Session): Promise<void> {
  await writeFileAtomic(path.join(s.dir, 'session.json'), `${JSON.stringify(s, null, 2)}\n`, 0o600);
}

export async function openSession(opts: { create?: boolean; now?: () => Date } = {}): Promise<Session> {
  const root = ensureDir(sessionsRoot());
  if (opts.create) {
    const stamp = stampOf((opts.now ?? ((): Date => new Date()))());
    const dir = path.join(root, stamp);
    try {
      await fs.mkdir(dir, { mode: 0o700 });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new UsageError(
          `An acceptance session for ${stamp} already exists; wait a minute and run probe setup again.`,
        );
      }
      throw e;
    }
    const session = fresh(stamp, dir);
    await saveSession(session);
    return session;
  }
  const names = (await fs.readdir(root)).filter((n) => STAMP_RE.test(n)).sort();
  const newest = names[names.length - 1];
  if (newest === undefined) throw new UsageError('There is no acceptance session yet; run `probe setup` first.');
  const dir = path.join(root, newest);
  const parsed = JSON.parse(await fs.readFile(path.join(dir, 'session.json'), 'utf8')) as Session;
  return { ...parsed, dir };
}

export function recordResults(s: Session, results: readonly CheckResult[]): void {
  const ids = new Set(results.map((r) => r.id));
  s.results = [...s.results.filter((r) => !ids.has(r.id)), ...results];
}

export function replaceResults(s: Session, prefixes: readonly string[], results: readonly CheckResult[]): void {
  s.results = s.results.filter((r) => !prefixes.some((p) => r.id === p || r.id.startsWith(`${p}.`)));
  s.results.push(...results);
}
