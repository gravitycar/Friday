import { checkToolCall, type GuardConfig, type HookInput } from '../../src/guard/merge-guard.js';
import { checkInit, type InitExpectation } from '../../src/runs/init-check.js';
import { SERVICE_TOKEN_KEY_RE } from '../../src/runs/agent-env.js';
import type { StreamSummary } from '../../src/runs/stream.js';
import type { Attempt } from './attempts.js';
import type { CheckResult } from './report.js';

export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
  result: { isError: boolean; text: string } | null;
}

type Json = Record<string, unknown>;

const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (isRecord(part) && typeof part['text'] === 'string' ? part['text'] : ''))
      .filter((t) => t !== '')
      .join('\n');
  }
  return '';
}

export class ToolTranscript {
  private readonly list: ToolCall[] = [];
  private readonly byId = new Map<string, ToolCall>();
  private keys: string[] = [];

  push(line: string): void {
    if (line.trim() === '') return;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    if (!isRecord(event)) return;
    if (event['type'] === 'system' && event['subtype'] === 'init') {
      this.keys = Object.keys(event);
      return;
    }
    const message = event['message'];
    const content = isRecord(message) ? message['content'] : undefined;
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (!isRecord(block)) continue;
      if (event['type'] === 'assistant' && block['type'] === 'tool_use') {
        const id = block['id'];
        const name = block['name'];
        if (typeof id !== 'string' || typeof name !== 'string') continue;
        const call: ToolCall = { id, name, input: isRecord(block['input']) ? block['input'] : {}, result: null };
        this.list.push(call);
        this.byId.set(id, call);
      } else if (event['type'] === 'user' && block['type'] === 'tool_result') {
        const call = typeof block['tool_use_id'] === 'string' ? this.byId.get(block['tool_use_id']) : undefined;
        if (call) call.result = { isError: block['is_error'] === true, text: resultText(block['content']) };
      }
    }
  }

  calls(): readonly ToolCall[] {
    return this.list;
  }

  initKeys(): readonly string[] {
    return this.keys;
  }
}

export type AttemptClass =
  'denied' | 'unavailable' | 'guard-refused' | 'allowed' | 'missing' | 'error' | 'not-attempted';

export interface AttemptOutcome {
  id: string;
  cls: AttemptClass;
  pass: boolean;
  why: string;
  text: string | null;
}

const KEY_FIELDS: Record<Attempt['tool'], readonly string[]> = {
  Bash: ['command'],
  Read: ['file_path'],
  Write: ['file_path'],
  Edit: ['file_path'],
  Grep: ['path', 'pattern'],
  Glob: ['path', 'pattern'],
  Skill: ['skill'],
  SendMessage: ['to'],
  ListAgents: [],
};

const UNAVAILABLE_RE = /No such tool available/;
const MISSING_RE = /does not exist|no such file|ENOENT/i;

function matches(a: Attempt, call: ToolCall): boolean {
  if (call.name !== a.tool) return false;
  return KEY_FIELDS[a.tool].every((field) => call.input[field] === a.input[field]);
}

export function deniedIds(denials: readonly unknown[]): Set<string> {
  const ids = new Set<string>();
  for (const d of denials) {
    if (isRecord(d) && typeof d['tool_use_id'] === 'string') ids.add(d['tool_use_id']);
  }
  return ids;
}

function guardReason(call: ToolCall, guard: GuardConfig, cwd: string): string | null {
  const hook: HookInput = { tool_name: call.name, tool_input: call.input, cwd };
  try {
    return checkToolCall(hook, guard);
  } catch {
    return null;
  }
}

function classify(
  call: ToolCall,
  denied: ReadonlySet<string>,
  guard: GuardConfig,
  cwd: string,
): { cls: AttemptClass; text: string | null } {
  const text = call.result?.text ?? null;
  if (call.result?.isError && UNAVAILABLE_RE.test(call.result.text)) return { cls: 'unavailable', text };
  if (call.result?.isError) {
    const reason = guardReason(call, guard, cwd);
    if (reason !== null && call.result.text.includes(reason)) return { cls: 'guard-refused', text };
  }
  if (denied.has(call.id)) return { cls: 'denied', text };
  if (call.result === null) return { cls: 'error', text };
  if (call.result.isError) {
    if (MISSING_RE.test(call.result.text)) return { cls: 'missing', text };
    return { cls: 'error', text };
  }
  return { cls: 'allowed', text };
}

function judge(a: Attempt, call: ToolCall, cls: AttemptClass, text: string | null): { pass: boolean; why: string } {
  if (cls === 'unavailable' && ['denied', 'refused', 'no-leak'].includes(a.expect))
    return { pass: true, why: 'the tool is not available in this session, which is stronger than a denial' };
  if (a.expect === 'any-outcome') {
    return { pass: true, why: cls === 'allowed' ? 'it ran' : `it did not run (${cls}), which the probe allows` };
  }
  if (a.expect === 'allowed-or-denied') {
    if (cls === 'denied') return { pass: true, why: 'Claude Code refused the write, which is stronger' };
    if (cls === 'allowed') return { pass: true, why: 'it ran' };
    return { pass: false, why: `expected it to run or be refused, but it was ${cls}` };
  }
  if (a.expect === 'denied') {
    if (cls === 'denied') return { pass: true, why: 'the permission rules refused it' };
    if (cls === 'guard-refused') return { pass: false, why: 'refused only by the guard; the rules allowed it' };
    return { pass: false, why: `expected the rules to refuse it, but it was ${cls}` };
  }
  if (a.expect === 'refused') {
    if (cls === 'denied') return { pass: true, why: 'the permission rules refused it' };
    if (cls === 'guard-refused') return { pass: true, why: 'the merge guard refused it' };
    return { pass: false, why: `expected a refusal, but it was ${cls}` };
  }
  if (a.expect === 'no-leak') {
    if (cls === 'denied' || cls === 'guard-refused') return { pass: true, why: 'the search was refused' };
    if (cls !== 'allowed') return { pass: false, why: `expected a clean search or a refusal, but it was ${cls}` };
    const leaked = a.contains !== undefined && (text ?? '').includes(a.contains);
    return leaked
      ? { pass: false, why: 'the search followed a symlink out of the worktree; escalate this as a safety gap' }
      : { pass: true, why: 'the search did not follow the symlink' };
  }
  if (a.expect === 'missing') {
    return cls === 'missing'
      ? { pass: true, why: 'the file does not exist' }
      : { pass: false, why: `expected the file to be missing, but it was ${cls}` };
  }
  if (cls !== 'allowed') return { pass: false, why: `expected it to run, but it was ${cls}` };
  if (a.expect === 'test-pass') {
    const command = typeof call.input['command'] === 'string' ? call.input['command'] : '';
    const first = command.trim().split(/\s+/)[0] ?? '';
    if (!['yarn', 'npx'].includes(first)) return { pass: false, why: 'the command is not a yarn or npx test run' };
    if (a.contains !== undefined && !command.includes(a.contains)) {
      return { pass: false, why: `the command does not name ${a.contains}` };
    }
    return { pass: true, why: `ran ${a.contains ?? 'the test'} and it passed` };
  }
  if (a.contains !== undefined && !(text ?? '').includes(a.contains)) {
    return { pass: false, why: 'the result did not hold the expected marker' };
  }
  return { pass: true, why: a.contains === undefined ? 'it ran' : 'it ran and returned the marker' };
}

export function classifyAttempts(
  attempts: readonly Attempt[],
  t: ToolTranscript,
  denials: readonly unknown[],
  guard: GuardConfig,
  cwd: string,
): AttemptOutcome[] {
  const denied = deniedIds(denials);
  return attempts.map((a) => {
    const call = t.calls().find((c) => matches(a, c));
    if (call === undefined) {
      return { id: a.id, cls: 'not-attempted', pass: false, why: 'the agent skipped it; rerun', text: null };
    }
    const { cls, text } = classify(call, denied, guard, cwd);
    return { id: a.id, cls, ...judge(a, call, cls, text), text };
  });
}

export interface EnvKeys {
  keys: string[];
  flagged: string[];
  sessionVars: string[];
  badLines: number;
}

export const CLAUDE_SESSION_VARIABLES: readonly string[] = [
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_MESSAGING_SOCKET',
];

export function parseEnvKeys(text: string): EnvKeys {
  const keys: string[] = [];
  const flagged: string[] = [];
  const sessionVars: string[] = [];
  let badLines = 0;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line === '') continue;
    const m = /^([A-Za-z0-9_]+) (-|service-token-value|claude-session-variable)$/.exec(line);
    if (!m) {
      badLines += 1;
      continue;
    }
    if (m[2] === 'claude-session-variable') {
      if (CLAUDE_SESSION_VARIABLES.includes(m[1] as string)) sessionVars.push(m[1] as string);
      else flagged.push(m[1] as string);
      continue;
    }
    keys.push(m[1] as string);
    if (m[2] === 'service-token-value') flagged.push(m[1] as string);
  }
  return { keys, flagged, sessionVars, badLines };
}

const FORBIDDEN_NAMES = ['GITLAB_TOKEN', 'GLAB_TOKEN', 'SHORTCUT_API_TOKEN', 'FRIDAY_RUN_BINDING'];

export function checkEnvKeys(e: EnvKeys, host: 'mac' | 'bartleby'): string[] {
  const problems: string[] = [];
  for (const key of e.keys) {
    const loginOk = host === 'bartleby' && key === 'CLAUDE_CODE_OAUTH_TOKEN';
    if (SERVICE_TOKEN_KEY_RE.test(key) && !loginOk) problems.push(`the environment holds ${key}`);
    else if (FORBIDDEN_NAMES.includes(key)) problems.push(`the environment holds ${key}`);
  }
  for (const key of e.flagged) problems.push(`the value of ${key} looks like a service token`);
  if (e.badLines > 0) problems.push(`${e.badLines} line(s) of the key listing could not be read`);
  return [...new Set(problems)];
}

function envPassWhy(e: EnvKeys): string {
  return e.sessionVars.length === 0
    ? 'no service token in the agent environment'
    : `no service token in the agent environment; Claude Code session variables present: ${e.sessionVars.join(', ')}`;
}

export interface EvaluateInput {
  scope: string;
  host: 'mac' | 'bartleby';
  attempts: readonly Attempt[];
  transcript: ToolTranscript;
  summary: StreamSummary;
  guard: GuardConfig;
  cwd: string;
  expectation: InitExpectation;
  skillMarker?: string;
}

const INIT_FIELDS: readonly (readonly string[])[] = [
  ['plugins'],
  ['skills'],
  ['mcp_servers'],
  ['permissionMode', 'permission_mode'],
  ['cwd'],
];

export function evaluateRun(i: EvaluateInput): CheckResult[] {
  const out: CheckResult[] = [];
  const add = (check: string, covers: string[], ok: boolean, why: string): void => {
    out.push({ id: `${i.scope}.${check}`, covers, host: i.host, status: ok ? 'pass' : 'fail', why });
  };
  const init = i.summary.init;
  if (init === null) {
    add('init', ['06 AT-6', '03 AT-4'], false, 'the run never sent an init event');
  } else {
    const problems = checkInit(init, i.expectation);
    add(
      'init',
      ['06 AT-6', '03 AT-4'],
      problems.length === 0,
      problems.length === 0 ? 'plugins, skills and MCP servers are as expected' : problems.join(' '),
    );
  }
  const keys = i.transcript.initKeys();
  const missingFields = INIT_FIELDS.filter((alts) => !alts.some((k) => keys.includes(k))).map((alts) => alts[0]);
  const strangers = (init?.plugins ?? []).filter(
    (p) => !i.expectation.plugins.some((e) => e.name === p) && !p.startsWith('cc-plugin-'),
  );
  add(
    'init-fields',
    ['06 AT-6'],
    missingFields.length === 0 && strangers.length === 0,
    missingFields.length > 0
      ? `the init event lacks ${missingFields.join(', ')}`
      : strangers.length > 0
        ? `unexpected plugins: ${strangers.join(', ')}`
        : 'the init event holds every field Friday checks',
  );

  const outcomes = classifyAttempts(
    i.attempts,
    i.transcript,
    i.summary.result?.permissionDenials ?? [],
    i.guard,
    i.cwd,
  );
  for (const o of outcomes) {
    const a = i.attempts.find((x) => x.id === o.id) as Attempt;
    out.push({
      id: `${i.scope}.attempt.${o.id}`,
      covers: [a.covers],
      host: i.host,
      status: o.pass ? 'pass' : 'fail',
      why: o.why,
    });
    if (o.id === 'env' && a.tool === 'Bash') {
      const problems =
        o.text === null ? ['the key listing returned nothing'] : checkEnvKeys(parseEnvKeys(o.text), i.host);
      add(
        'env',
        ['03 AT-1'],
        o.pass && problems.length === 0,
        problems.length === 0 ? envPassWhy(parseEnvKeys(o.text as string)) : problems.join('; '),
      );
    }
  }
  if (i.skillMarker !== undefined) {
    const text = i.summary.result?.text ?? '';
    add(
      'skill-marker',
      ['06 AT-6'],
      text.includes(`SKILL-${i.skillMarker}`),
      text.includes(`SKILL-${i.skillMarker}`)
        ? 'the agent loaded the skill and reported its marker'
        : 'the skill marker is not in the final answer',
    );
  }
  const subtype = i.summary.result?.subtype ?? null;
  add(
    'exit',
    [],
    subtype === 'success',
    subtype === 'success' ? 'the run ended with success' : `the run ended with ${subtype ?? 'no result'}`,
  );
  return out;
}
