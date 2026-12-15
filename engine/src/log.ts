import fs from 'node:fs';
import path from 'node:path';
import { engineLogPath, ensureDir } from './paths.js';
import { SHORTCUT_PREFIXED_ANYWHERE_SOURCE } from './credentials/shortcut-shape.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogFields = Record<string, unknown>;

export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
  child(name: string): Logger;
  close(): Promise<void>;
}

export interface LoggerOptions {
  name: string;
  file?: string;
  level?: LogLevel;
  sink?: (line: string) => void;
  alsoStderr?: boolean;
  now?: () => Date;
}

export class InvalidLogLevelError extends Error {}

const LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];
const SECRET_KEY = /token|secret|password|passwd|authorization|cookie|api[-_]?key/i;
const GITLAB_TOKEN = /glpat-[A-Za-z0-9_-]{16,}/g;
const SHORTCUT_TOKEN = new RegExp(SHORTCUT_PREFIXED_ANYWHERE_SOURCE, 'g');
const MAX_DEPTH = 8;
const ENVELOPE = new Set(['ts', 'level', 'name', 'msg']);

export function levelFromEnv(env: NodeJS.ProcessEnv = process.env): LogLevel {
  const raw = env['FRIDAY_LOG_LEVEL'];
  if (raw === undefined || raw === '') return 'info';
  const found = LEVELS.find((l) => l === raw);
  if (found === undefined)
    throw new InvalidLogLevelError(`FRIDAY_LOG_LEVEL must be one of ${LEVELS.join(', ')}, got "${raw}"`);
  return found;
}

export function redactString(text: string): string {
  return text.replace(GITLAB_TOKEN, '[redacted]').replace(SHORTCUT_TOKEN, '[redacted]');
}

function redactValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') return redactString(value);
  if (value instanceof Error) {
    return redactValue({ name: value.name, message: value.message, stack: value.stack }, depth, seen);
  }
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[cycle]';
  if (depth >= MAX_DEPTH) return '[depth]';
  seen.add(value);
  let out: unknown;
  if (Array.isArray(value)) {
    out = value.map((v) => redactValue(v, depth + 1, seen));
  } else {
    const obj: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      obj[k] = SECRET_KEY.test(k) ? '[redacted]' : redactValue(v, depth + 1, seen);
    }
    out = obj;
  }
  seen.delete(value);
  return out;
}

export function redact(value: unknown): unknown {
  return redactValue(value, 0, new WeakSet());
}

interface Shared {
  write(line: string): void;
  close(): Promise<void>;
  level: LogLevel;
  now: () => Date;
}

function makeLogger(name: string, shared: Shared): Logger {
  const emit = (level: LogLevel, msg: string, fields?: LogFields): void => {
    if (LEVELS.indexOf(level) < LEVELS.indexOf(shared.level)) return;
    const extra: Record<string, unknown> = {};
    const moved: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(redact(fields ?? {}) as Record<string, unknown>)) {
      if (ENVELOPE.has(k)) moved[k] = v;
      else extra[k] = v;
    }
    const entry: Record<string, unknown> = {
      ts: shared.now().toISOString(),
      level,
      name,
      msg: redact(msg),
      ...extra,
    };
    if (Object.keys(moved).length > 0) entry['fields'] = moved;
    shared.write(JSON.stringify(entry));
  };
  return {
    debug: (m, f) => emit('debug', m, f),
    info: (m, f) => emit('info', m, f),
    warn: (m, f) => emit('warn', m, f),
    error: (m, f) => emit('error', m, f),
    child: (child) => makeLogger(`${name}.${child}`, shared),
    close: () => shared.close(),
  };
}

export function createLogger(opts: LoggerOptions): Logger {
  const level = opts.level ?? levelFromEnv();
  const now = opts.now ?? (() => new Date());
  let write: (line: string) => void;
  let close: () => Promise<void>;
  if (opts.sink) {
    write = opts.sink;
    close = () => Promise.resolve();
  } else {
    const file = opts.file ?? engineLogPath();
    ensureDir(path.dirname(file));
    const stream = fs.createWriteStream(file, { flags: 'a', mode: 0o600 });
    let streamError: Error | undefined;
    stream.on('error', (err) => {
      streamError ??= err;
      process.stderr.write(`friday log write failed: ${err.message}\n`);
    });
    write = (line) => {
      stream.write(line + '\n');
    };
    close = () =>
      new Promise<void>((resolve, reject) => {
        const finish = (): void => (streamError ? reject(streamError) : resolve());
        if (stream.destroyed) finish();
        else stream.end(finish);
      });
  }
  const sinkWrite = write;
  const finalWrite = opts.alsoStderr
    ? (line: string): void => {
        sinkWrite(line);
        process.stderr.write(line + '\n');
      }
    : sinkWrite;
  return makeLogger(opts.name, { write: finalWrite, close, level, now });
}
