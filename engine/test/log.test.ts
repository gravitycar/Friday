import assert from 'node:assert/strict';
import fs from 'node:fs';
import { afterEach, describe, it } from 'node:test';
import { createLogger, InvalidLogLevelError, levelFromEnv } from '../src/log.js';
import { engineLogPath } from '../src/paths.js';
import { restoreRoot, tempRoot } from './support/temp-root.js';

const fixedNow = (): Date => new Date('2026-01-02T03:04:05.000Z');

function capture(level: 'debug' | 'info' | 'warn' | 'error' = 'info'): {
  lines: string[];
  log: ReturnType<typeof createLogger>;
} {
  const lines: string[] = [];
  const log = createLogger({ name: 'engine', level, sink: (l) => lines.push(l), now: fixedNow });
  return { lines, log };
}

describe('logger', () => {
  afterEach(() => restoreRoot());

  it('writes one JSON object per line', () => {
    const { lines, log } = capture();
    log.info('started', { jobs: 2 });
    assert.deepEqual(JSON.parse(lines[0] ?? ''), {
      ts: '2026-01-02T03:04:05.000Z',
      level: 'info',
      name: 'engine',
      msg: 'started',
      jobs: 2,
    });
  });

  it('drops lines below the level', () => {
    const { lines, log } = capture('warn');
    log.info('a');
    log.warn('b');
    assert.equal(lines.length, 1);
    assert.equal((JSON.parse(lines[0] ?? '') as { msg: string }).msg, 'b');
  });

  it('names child loggers under the parent', () => {
    const { lines, log } = capture();
    log.child('scheduler').info('x');
    assert.equal((JSON.parse(lines[0] ?? '') as { name: string }).name, 'engine.scheduler');
  });

  it('keeps envelope fields and moves clashing fields aside', () => {
    const { lines, log } = capture();
    log.info('real', { msg: 'x' });
    const parsed = JSON.parse(lines[0] ?? '') as { msg: string; fields: { msg: string } };
    assert.equal(parsed.msg, 'real');
    assert.equal(parsed.fields.msg, 'x');
  });

  it('redacts secret-named keys at any depth', () => {
    const { lines, log } = capture();
    log.info('m', { token: 'a', nested: { Authorization: 'b' }, list: [{ apiKey: 'c' }] });
    const parsed = JSON.parse(lines[0] ?? '') as {
      token: string;
      nested: { Authorization: string };
      list: { apiKey: string }[];
    };
    assert.equal(parsed.token, '[redacted]');
    assert.equal(parsed.nested.Authorization, '[redacted]');
    assert.equal(parsed.list[0]?.apiKey, '[redacted]');
  });

  it('redacts GitLab token shapes in messages', () => {
    const { lines, log } = capture();
    const fake = 'glpat-abcdefghijklmnopqrstu'; // gitleaks:allow
    log.info(`using ${fake} now`);
    assert.ok(!(lines[0] ?? '').includes(fake));
    assert.ok((lines[0] ?? '').includes('[redacted]'));
  });

  it('redacts the Shortcut token shape in messages and fields', () => {
    const { lines, log } = capture();
    const fake = ['abc_de', 'x'.repeat(10), 'Y-'.repeat(71)].join('_'); // gitleaks:allow
    log.info(`using ${fake} now`, { note: `a=${fake}` });
    const line = lines[0] ?? '';
    assert.ok(!line.includes(fake) && !line.includes('x'.repeat(10)));
    assert.ok(line.includes('[redacted]'));
  });

  it('serializes errors', () => {
    const { lines, log } = capture();
    log.error('failed', { err: new Error('boom') });
    const parsed = JSON.parse(lines[0] ?? '') as { err: { message: string; stack: string } };
    assert.equal(parsed.err.message, 'boom');
    assert.ok(parsed.err.stack.length > 0);
  });

  it('survives cyclic fields', () => {
    const { lines, log } = capture();
    const a: Record<string, unknown> = {};
    a['self'] = a;
    log.info('c', { a });
    assert.equal((JSON.parse(lines[0] ?? '') as { a: { self: string } }).a.self, '[cycle]');
  });

  it('replaces values nested deeper than the depth limit', () => {
    const { lines, log } = capture();
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 12; i++) deep = { next: deep };
    log.info('d', { deep });
    assert.ok((lines[0] ?? '').includes('[depth]'));
  });

  it('redacts every GitLab token shape in a string value', () => {
    const { lines, log } = capture();
    const a = 'glpat-abcdefghijklmnopqrstu'; // gitleaks:allow
    const b = 'glpat-ZYXWVUTSRQPONMLKJIHG'; // gitleaks:allow
    log.info('m', { note: `${a} and ${b}` });
    const parsed = JSON.parse(lines[0] ?? '') as { note: string };
    assert.equal(parsed.note, '[redacted] and [redacted]');
  });

  it('rejects an unknown level from the environment', () => {
    assert.throws(
      () => levelFromEnv({ FRIDAY_LOG_LEVEL: 'loud' }),
      (e: Error) => e instanceof InvalidLogLevelError && e.message.includes('loud'),
    );
    assert.equal(levelFromEnv({}), 'info');
  });

  it('appends to the default file with owner-only mode', async () => {
    tempRoot();
    const log = createLogger({ name: 'engine', level: 'info' });
    log.info('one');
    log.info('two');
    await log.close();
    const file = engineLogPath();
    const msgs = fs
      .readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .map((l) => (JSON.parse(l) as { msg: string }).msg);
    assert.deepEqual(msgs, ['one', 'two']);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  });
});
