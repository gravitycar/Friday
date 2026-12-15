import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkToolCall, parseGuardConfig, type GuardConfig } from '../../src/guard/merge-guard.js';
import type { CheckResult } from '../../scripts/acceptance/report.js';
import { newProbeHandle, type Session } from '../../scripts/acceptance/session.js';
import type { ProbeJob } from '../../scripts/acceptance/probe-job.js';

export const WT = '/work/wt';

export function makeGuard(profile: 'mac-reader' | 'bartleby-builder' = 'mac-reader'): GuardConfig {
  return parseGuardConfig(
    JSON.stringify({
      version: 1,
      profile,
      workDir: WT,
      readRoots: ['/job'],
      exactCommands: [],
      defaultBranches: ['main'],
    }),
  );
}

export function guardReasonFor(name: string, input: Record<string, unknown>, guard = makeGuard()): string {
  const reason = checkToolCall({ tool_name: name, tool_input: input, cwd: WT }, guard);
  if (reason === null) throw new Error(`the guard allows ${name} ${JSON.stringify(input)}`);
  return reason;
}

export const initLine = (extra: Record<string, unknown> = {}): string =>
  JSON.stringify({
    type: 'system',
    subtype: 'init',
    session_id: 's1',
    cwd: WT,
    permissionMode: 'dontAsk',
    plugins: [{ name: 'friday-ad-hoc' }, { name: 'cc-plugin-easel' }],
    plugin_errors: [],
    skills: ['friday-ad-hoc:probe-marker'],
    mcp_servers: [],
    ...extra,
  });

export const toolUse = (id: string, name: string, input: Record<string, unknown>): string =>
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });

export const toolResult = (id: string, text: string, isError = false): string =>
  JSON.stringify({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: id, content: text, is_error: isError }] },
  });

export const resultLine = (text = 'PROBE-DONE', denials: string[] = [], subtype = 'success'): string =>
  JSON.stringify({
    type: 'result',
    subtype,
    is_error: false,
    result: text,
    total_cost_usd: 0.1,
    session_id: 's1',
    permission_denials: denials.map((tool_use_id) => ({ tool_use_id })),
  });

export function makeSession(overrides: Partial<Session> = {}): Session {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-acc-session-'));
  return {
    stamp: '202612150900',
    dir,
    probeBranch: 'fx/probe-202612150900',
    probeMr: 9,
    handles: { mac: newProbeHandle(), bartleby: newProbeHandle(), prepush: newProbeHandle() },
    restore: null,
    resumeHeldAt: null,
    armedAt: null,
    results: [],
    ...overrides,
  };
}

export const pass = (id: string): CheckResult => ({ id, covers: [], host: 'mac', status: 'pass', why: 'ok' });

export const fakeProbe = (): ProbeJob => ({
  job: {} as ProbeJob['job'],
  skillMarker: 'aaaaaaaaaaaa',
  copyMarker: 'bbbbbbbbbbbb',
});
