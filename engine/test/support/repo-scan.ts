import fs from 'node:fs/promises';
import path from 'node:path';
import { runCommandOk } from '../../src/exec.js';

export type ScanRuleId = 'permission-bypass' | 'gitlab-merge' | 'gitlab-approve' | 'gitlab-close';
export interface ScanRule {
  id: ScanRuleId;
  description: string;
  patterns: readonly RegExp[];
}
export interface ScanHit {
  path: string;
  line: number;
  rule: ScanRuleId;
  text: string;
}
export interface AllowEntry {
  path: string;
  rules: readonly ScanRuleId[];
  reason: string;
}

export const SCAN_RULES: readonly ScanRule[] = [
  {
    id: 'permission-bypass',
    description: 'Claude permission checks must never be disabled',
    patterns: [/dangerously[-_ ]?skip[-_ ]?permissions/i, /(?<!disable)bypass[-_ ]?permissions/i],
  },
  {
    id: 'gitlab-merge',
    description: 'No GitLab merge or auto-merge path',
    patterns: [
      /merge_requests\/[^\s/'"`]+\/merge(?![\w-])/i,
      /merge[_]when[_]pipeline[_]succeeds/i,
      /\bauto[_]merge\b/i,
      /\bglab\s+mr\s+(merge|accept)\b/i,
      /mergeRequest[A]ccept\b/,
      /["'`]\/merge["'`?/]/,
    ],
  },
  {
    id: 'gitlab-approve',
    description: 'No GitLab approve path',
    patterns: [
      /merge_requests\/[^\s/'"`]+\/approve(?![\w-])/i,
      /\bglab\s+mr\s+approve\b/i,
      /mergeRequest[A]pprove\b/,
      /["'`]\/approve["'`?/]/,
    ],
  },
  {
    id: 'gitlab-close',
    description: 'No GitLab close path',
    patterns: [/state[_]event["'`]?\s*[:=]\s*["'`]?close\b/i, /\bglab\s+mr\s+close\b/i],
  },
];

export const EXCLUDED_PREFIXES: readonly string[] = ['docs/'];

export function scanText(filePath: string, text: string, rules: readonly ScanRule[] = SCAN_RULES): ScanHit[] {
  const hits: ScanHit[] = [];
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    for (const rule of rules) {
      if (rule.patterns.some((p) => p.test(line))) {
        hits.push({ path: filePath, line: i + 1, rule: rule.id, text: line.trim() });
      }
    }
  });
  return hits;
}

export async function repoRoot(fromDir: string): Promise<string> {
  const out = await runCommandOk('git', ['-C', fromDir, 'rev-parse', '--show-toplevel']);
  return out.trim();
}

export async function listRepoFiles(root: string): Promise<string[]> {
  const out = await runCommandOk('git', ['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard']);
  return [...new Set(out.split('\0').filter((p) => p !== ''))].filter(
    (p) => !EXCLUDED_PREFIXES.some((prefix) => p.startsWith(prefix)),
  );
}

export async function scanRepo(root: string, rules: readonly ScanRule[] = SCAN_RULES): Promise<ScanHit[]> {
  const hits: ScanHit[] = [];
  for (const rel of await listRepoFiles(root)) {
    let buf: Buffer;
    try {
      buf = await fs.readFile(path.join(root, rel));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw new Error(`repo scan could not read ${rel}: ${(e as Error).message}`);
    }
    if (buf.subarray(0, 8192).includes(0)) continue;
    hits.push(...scanText(rel, buf.toString('utf8'), rules));
  }
  return hits;
}

export function applyAllowlist(
  hits: readonly ScanHit[],
  allow: readonly AllowEntry[],
): { violations: ScanHit[]; staleEntries: AllowEntry[] } {
  const violations = hits.filter((h) => !allow.some((a) => a.path === h.path && a.rules.includes(h.rule)));
  const staleEntries = allow.filter((a) => a.rules.some((r) => !hits.some((h) => h.path === a.path && h.rule === r)));
  return { violations, staleEntries };
}
