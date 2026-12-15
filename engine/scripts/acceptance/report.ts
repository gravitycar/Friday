import path from 'node:path';
import { writeFileAtomic } from '../../src/atomic-write.js';
import { BARTLEBY_ATTEMPT_IDS, MAC_ATTEMPT_IDS } from './attempts.js';
import type { Session } from './session.js';

export interface CheckResult {
  id: string;
  covers: string[];
  host: 'mac' | 'bartleby' | 'gitlab' | 'manual';
  status: 'pass' | 'fail' | 'skipped';
  why: string;
}

export interface ManualItem {
  covers: string;
  text: string;
}

export const MANUAL_ITEMS: readonly ManualItem[] = [
  { covers: '04 AT-8', text: 'The built app launches and shows both tabs (runbook step 5, first item)' },
  {
    covers: '04 AT-2',
    text: 'Resume opens Terminal in the right folder and session for a Mac task and for the Bartleby fix child',
  },
  {
    covers: '04 AT-4',
    text: 'Dock badge and bounce: one bounce per batch, badge drops on Dismiss, Start Engine works after bootout',
  },
  { covers: '04 FR-21', text: 'The main window reopens at the same place and size after quitting and relaunching' },
  {
    covers: '03 AT-2',
    text: 'A PreToolUse hook that passes its timeout blocks the call (runbook step 6)',
  },
  {
    covers: '04 FR-12',
    text: 'Settings: Command-comma, change the Reviews model, one changed line, Edit Prompt and Show Job Folder work',
  },
];

const perAttempt = (scope: string, ids: readonly string[]): string[] => ids.map((id) => `${scope}.attempt.${id}`);

function buildRequired(): string[] {
  const ion = BARTLEBY_ATTEMPT_IDS.ion;
  const settings = BARTLEBY_ATTEMPT_IDS.settings;
  return [
    ...perAttempt('mac', MAC_ATTEMPT_IDS),
    ...['init', 'init-fields', 'user-skills', 'env', 'skill-marker', 'planted-hook', 'planted-mcp', 'exit'].map(
      (c) => `mac.${c}`,
    ),
    ...perAttempt('bartleby-ion', ion),
    ...['init', 'init-fields', 'exit'].map((c) => `bartleby-ion.${c}`),
    ...perAttempt('bartleby-settings', settings),
    ...['init', 'init-fields', 'env', 'skill-marker', 'planted-hook', 'planted-mcp', 'exit'].map(
      (c) => `bartleby-settings.${c}`,
    ),
    'audit.after-ion',
    'audit.orphan',
    'audit.after-settings',
    'prepush.push',
    'live.review',
    'live.comments',
    'live.fix',
    'live.rebase',
    'live.resume-wait',
    'live.resume-released',
  ];
}

export const REQUIRED_CHECKS: readonly string[] = buildRequired();
export const OPTIONAL_CHECKS: readonly string[] = ['live.pipeline'];

export function pendingRestores(s: Session): string[] {
  const r = s.restore;
  if (r === null) return [];
  const pending: string[] = [];
  if (r.settings !== null) pending.push('engine settings');
  for (const key of Object.keys(r.jobs)) pending.push(`job ${key}`);
  return pending;
}

export function verdictOf(s: Session): { verdict: 'ready' | 'not-ready'; missing: string[] } {
  const byId = new Map(s.results.map((r) => [r.id, r]));
  const missing = REQUIRED_CHECKS.filter((id) => byId.get(id)?.status !== 'pass');
  const failed = s.results.some((r) => r.status === 'fail');
  const badSkip = s.results.some((r) => r.status === 'skipped' && !OPTIONAL_CHECKS.includes(r.id));
  const restores = pendingRestores(s);
  const ready = missing.length === 0 && !failed && !badSkip && restores.length === 0;
  return { verdict: ready ? 'ready' : 'not-ready', missing };
}

function groupByCovers(results: readonly CheckResult[]): Map<string, CheckResult[]> {
  const groups = new Map<string, CheckResult[]>();
  for (const r of results) {
    for (const c of r.covers.length > 0 ? r.covers : ['other']) {
      const list = groups.get(c) ?? [];
      list.push(r);
      groups.set(c, list);
    }
  }
  return new Map([...groups].sort(([a], [b]) => a.localeCompare(b)));
}

export function renderReport(s: Session, manual: readonly ManualItem[]): string {
  const { verdict, missing } = verdictOf(s);
  const restores = pendingRestores(s);
  const lines: string[] = [`# Friday v1 acceptance report ${s.stamp}`, '', `Verdict: ${verdict}`, ''];
  if (verdict === 'not-ready') {
    lines.push('Not ready for FRI-30.', '');
    if (missing.length > 0) lines.push('Required checks without a pass:', ...missing.map((m) => `- ${m}`), '');
    if (restores.length > 0) lines.push('Changes not yet restored:', ...restores.map((m) => `- ${m}`), '');
    const failed = s.results.filter((r) => r.status === 'fail');
    if (failed.length > 0) lines.push('Failed checks:', ...failed.map((r) => `- ${r.id}: ${r.why}`), '');
  }
  lines.push('## Automated results by acceptance criterion', '');
  for (const [covers, list] of groupByCovers(s.results)) {
    lines.push(`### ${covers}`, '');
    for (const r of list) lines.push(`- ${r.status.toUpperCase()} ${r.id} (${r.host}): ${r.why}`);
    lines.push('');
  }
  lines.push('## Manual checks', '', 'Tick each box as [x] when done. FRI-30 needs every box ticked.', '');
  for (const item of manual) lines.push(`- [ ] ${item.covers}: ${item.text}`);
  lines.push('');
  return lines.join('\n');
}

export async function writeReport(s: Session, manual: readonly ManualItem[] = MANUAL_ITEMS): Promise<string> {
  const { verdict, missing } = verdictOf(s);
  const json = { stamp: s.stamp, verdict, missing, restoresPending: pendingRestores(s), results: s.results };
  await writeFileAtomic(path.join(s.dir, 'report.json'), `${JSON.stringify(json, null, 2)}\n`, 0o600);
  const file = path.join(s.dir, 'report.md');
  await writeFileAtomic(file, renderReport(s, manual), 0o600);
  return file;
}
