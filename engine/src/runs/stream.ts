import type { Logger } from '../log.js';

export interface InitInfo {
  sessionId: string | null;
  cwd: string | null;
  permissionMode: string | null;
  plugins: string[];
  pluginErrors: unknown[];
  skills: string[];
  mcpServers: { name: string; status: string }[];
  mcpServerErrors: unknown[];
}

export interface ResultInfo {
  subtype: string | null;
  isError: boolean;
  text: string;
  costUsd: number | null;
  sessionId: string | null;
  terminalReason: string | null;
  apiErrorStatus: number | null;
  apiErrorType: string | null;
  permissionDenials: unknown[];
}

export interface UsageLimitSignal {
  resetsAt: Date | null;
  kind: 'timed' | 'credits';
  source: 'event' | 'result-text' | 'api-429' | 'assistant-error';
}

export interface StreamSummary {
  init: InitInfo | null;
  result: ResultInfo | null;
  sessionId: string | null;
  usageLimit: UsageLimitSignal | null;
  badLines: number;
  firstBadLine: string | null;
}

type Json = Record<string, unknown>;

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const RESET_RE = /resets\s+(?:(Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i;
const SUBSCRIPTION_LIMIT_RE = /You've hit your (session|weekly|Opus|Sonnet|Fable) limit/;
const CREDITS_RE = /spend limit|Credit balance is too low|credits required/i;

function isRecord(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function list(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function nameOf(v: unknown): string | null {
  if (typeof v === 'string') return v;
  if (isRecord(v)) return str(v['name']);
  return null;
}

function names(v: unknown): string[] {
  return list(v)
    .map(nameOf)
    .filter((n): n is string => n !== null);
}

export function parseResetText(text: string, now: Date): Date | null {
  const m = RESET_RE.exec(text);
  if (!m) return null;
  let hour = Number(m[2]);
  const minute = m[3] === undefined ? 0 : Number(m[3]);
  if (hour < 1 || hour > 12 || minute > 59) return null;
  const pm = (m[4] as string).toLowerCase() === 'pm';
  hour = (hour % 12) + (pm ? 12 : 0);
  const day = m[1] === undefined ? null : DAYS.indexOf(m[1].toLowerCase());
  for (let ahead = 0; ahead <= 7; ahead += 1) {
    const candidate = new Date(now);
    candidate.setDate(candidate.getDate() + ahead);
    candidate.setHours(hour, minute, 0, 0);
    if (candidate.getTime() <= now.getTime()) continue;
    if (day !== null && candidate.getDay() !== day) continue;
    return candidate;
  }
  return null;
}

export class StreamParser {
  private init: InitInfo | null = null;
  private result: ResultInfo | null = null;
  private sessionId: string | null = null;
  private usageLimit: UsageLimitSignal | null = null;
  private badLines = 0;
  private firstBadLine: string | null = null;

  constructor(private readonly opts: { now: () => Date; log: Logger; onInit?: (i: InitInfo) => void }) {}

  push(line: string): void {
    if (line.trim() === '') return;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      this.badLines += 1;
      this.firstBadLine ??= line.slice(0, 300);
      this.opts.log.warn('claude stream line is not JSON', { line: line.slice(0, 300) });
      return;
    }
    if (!isRecord(event)) {
      this.badLines += 1;
      this.firstBadLine ??= line.slice(0, 300);
      return;
    }
    const type = str(event['type']);
    const subtype = str(event['subtype']);
    if (type === 'system' && subtype === 'init') this.onInit(event);
    else if (type === 'system' && subtype === 'api_retry')
      this.opts.log.info('claude is retrying an api call', { event });
    else if (type === 'rate_limit_event') this.onRateLimit(event);
    else if (type === 'assistant') this.onAssistant(event);
    else if (type === 'result') this.onResult(event);
  }

  summary(): StreamSummary {
    return {
      init: this.init,
      result: this.result,
      sessionId: this.sessionId,
      usageLimit: this.usageLimit,
      badLines: this.badLines,
      firstBadLine: this.firstBadLine,
    };
  }

  private onInit(event: Json): void {
    if (this.init) {
      this.opts.log.warn('claude sent a second init event; ignored');
      return;
    }
    const sessionId = str(event['session_id']);
    this.init = {
      sessionId,
      cwd: str(event['cwd']),
      permissionMode: str(event['permissionMode']) ?? str(event['permission_mode']),
      plugins: names(event['plugins']),
      pluginErrors: list(event['plugin_errors']),
      skills: names(event['skills']),
      mcpServers: list(event['mcp_servers'])
        .filter(isRecord)
        .map((s) => ({ name: str(s['name']) ?? '', status: str(s['status']) ?? '' })),
      mcpServerErrors: list(event['mcp_server_errors']),
    };
    if (sessionId) this.sessionId = sessionId;
    this.opts.onInit?.(this.init);
  }

  private onRateLimit(event: Json): void {
    const info = isRecord(event['rate_limit_info']) ? event['rate_limit_info'] : event;
    const status = str(info['status']);
    if (status !== 'allowed') this.opts.log.info('claude rate limit event', { rate_limit_info: info });
    if (status !== 'rejected') return;
    const resets = typeof info['resetsAt'] === 'number' ? new Date(info['resetsAt'] * 1000) : null;
    const credits = (str(info['errorCode']) ?? str(event['errorCode'])) === 'credits_required';
    this.usageLimit = { resetsAt: resets, kind: credits ? 'credits' : 'timed', source: 'event' };
  }

  private onAssistant(event: Json): void {
    if (str(event['error']) === 'rate_limit' && this.usageLimit === null)
      this.usageLimit = { resetsAt: null, kind: 'timed', source: 'assistant-error' };
  }

  private onResult(event: Json): void {
    const sessionId = str(event['session_id']);
    const result: ResultInfo = {
      subtype: str(event['subtype']),
      isError: event['is_error'] === true,
      text: str(event['result']) ?? '',
      costUsd: typeof event['total_cost_usd'] === 'number' ? event['total_cost_usd'] : null,
      sessionId,
      terminalReason: str(event['terminal_reason']),
      apiErrorStatus: typeof event['api_error_status'] === 'number' ? event['api_error_status'] : null,
      apiErrorType: str(event['api_error_type']),
      permissionDenials: list(event['permission_denials']),
    };
    this.result = result;
    if (sessionId) this.sessionId = sessionId;
    if (this.usageLimit !== null) return;
    if (SUBSCRIPTION_LIMIT_RE.test(result.text)) {
      this.usageLimit = {
        resetsAt: parseResetText(result.text, this.opts.now()),
        kind: 'timed',
        source: 'result-text',
      };
    } else if (CREDITS_RE.test(result.text)) {
      this.usageLimit = { resetsAt: null, kind: 'credits', source: 'result-text' };
    } else if (
      result.terminalReason === 'blocking_limit' ||
      (result.apiErrorStatus === 429 && result.apiErrorType === 'rate_limit_error')
    ) {
      this.usageLimit = { resetsAt: null, kind: 'timed', source: 'api-429' };
    }
  }
}
