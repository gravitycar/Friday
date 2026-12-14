import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createLogger } from '../src/log.js';
import { parseResetText, StreamParser } from '../src/runs/stream.js';
import { fixtureLines } from './support/fake-claude.js';

function parse(name: string, now = new Date('2026-12-14T12:00:00Z')): ReturnType<StreamParser['summary']> {
  const p = new StreamParser({ now: () => now, log: createLogger({ name: 't', sink: () => undefined }) });
  for (const l of fixtureLines(name)) p.push(l);
  return p.summary();
}

describe('StreamParser', () => {
  it('reads the init and result of a successful run', () => {
    const s = parse('success');
    assert.equal(s.sessionId, 'sess-1');
    assert.equal(s.result?.costUsd, 0.12);
    assert.deepEqual(s.init?.plugins, ['friday-ad-hoc', 'cc-plugin-easel']);
    assert.equal(s.usageLimit, null);
  });

  it('reads a rejected rate limit event', () => {
    const s = parse('rate-limited');
    assert.equal(s.usageLimit?.source, 'event');
    assert.equal(s.usageLimit?.resetsAt?.getTime(), 1797209400 * 1000);
  });

  it('reads reset text from a subscription limit', () => {
    const s = parse('subscription-limit-text');
    assert.equal(s.usageLimit?.source, 'result-text');
    assert.equal(s.usageLimit?.resetsAt?.getHours(), 15);
  });

  it('sets no usage limit for an auth failure and counts junk lines', () => {
    assert.equal(parse('auth-failure').usageLimit, null);
    const p = new StreamParser({ now: () => new Date(), log: createLogger({ name: 't', sink: () => undefined }) });
    p.push('not json');
    assert.equal(p.summary().badLines, 1);
  });

  it('returns null for text it cannot read', () => {
    assert.equal(parseResetText('soon', new Date()), null);
  });
});

function fresh(now = new Date('2026-12-14T12:00:00Z')): StreamParser {
  return new StreamParser({ now: () => now, log: createLogger({ name: 't', sink: () => undefined }) });
}

describe('StreamParser rows', () => {
  it('reads a rejected event into a timed limit with the epoch-seconds reset', () => {
    const p = fresh();
    p.push('{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","resetsAt":1797209400}}');
    const s = p.summary();
    assert.equal(s.usageLimit?.kind, 'timed');
    assert.equal(s.usageLimit?.source, 'event');
    assert.equal(s.usageLimit?.resetsAt?.toISOString(), new Date(1797209400 * 1000).toISOString());
  });

  it('reads a credits_required rejection as credits', () => {
    const p = fresh();
    p.push('{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","errorCode":"credits_required"}}');
    assert.equal(p.summary().usageLimit?.kind, 'credits');
  });

  it('ignores an allowed event', () => {
    const p = fresh();
    p.push('{"type":"rate_limit_event","rate_limit_info":{"status":"allowed"}}');
    assert.equal(p.summary().usageLimit, null);
  });

  it('keeps a rejected event limit over a later result text', () => {
    const s = parse('rate-limited');
    assert.equal(s.usageLimit?.source, 'event');
    assert.equal(s.result?.isError, true);
  });

  it('reads a 429 result with no reset', () => {
    const p = fresh();
    p.push(
      '{"type":"result","subtype":"success","is_error":true,"result":"x","api_error_status":429,"api_error_type":"rate_limit_error"}',
    );
    const s = p.summary();
    assert.equal(s.usageLimit?.source, 'api-429');
    assert.equal(s.usageLimit?.resetsAt, null);
  });

  it('reads an assistant rate_limit error', () => {
    const p = fresh();
    p.push('{"type":"assistant","error":"rate_limit"}');
    assert.equal(p.summary().usageLimit?.source, 'assistant-error');
  });

  it('reads credit and spend limit text as credits', () => {
    for (const text of ['Credit balance is too low', 'You reached your spend limit', 'credits required']) {
      const p = fresh();
      p.push(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: text }));
      assert.equal(p.summary().usageLimit?.kind, 'credits');
    }
  });

  it('puts the subscription reset at the next local 15:45', () => {
    const now = new Date(2026, 11, 14, 12, 0, 0);
    const s = parse('subscription-limit-text', now);
    const at = s.usageLimit?.resetsAt;
    assert.deepEqual(
      [at?.getFullYear(), at?.getMonth(), at?.getDate(), at?.getHours(), at?.getMinutes()],
      [2026, 11, 14, 15, 45],
    );
  });

  it('rolls a past reset time to the next day and honours a weekday', () => {
    const now = new Date(2026, 11, 14, 16, 0, 0);
    assert.equal(parseResetText('resets 3:45pm', now)?.getDate(), 15);
    assert.equal(parseResetText('resets 9am', now)?.getHours(), 9);
    const friday = parseResetText('resets Fri 9am', now);
    assert.equal(friday?.getDay(), 5);
    assert.ok((friday?.getTime() ?? 0) > now.getTime());
    assert.equal(parseResetText('resets 13pm', now), null);
  });

  it('sets no limit for an auth failure whatever its exit code', () => {
    const s = parse('auth-failure');
    assert.equal(s.usageLimit, null);
    assert.equal(s.result?.isError, true);
  });

  it('counts a junk line and a non-object line and still parses the rest', () => {
    const p = fresh();
    p.push('not json');
    p.push('[1,2]');
    p.push('');
    for (const l of fixtureLines('success')) p.push(l);
    const s = p.summary();
    assert.equal(s.badLines, 2);
    assert.equal(s.firstBadLine, 'not json');
    assert.equal(s.result?.costUsd, 0.12);
  });

  it('calls onInit once and ignores a second init', () => {
    const seen: string[] = [];
    const p = new StreamParser({
      now: () => new Date(),
      log: createLogger({ name: 't', sink: () => undefined }),
      onInit: (i) => seen.push(i.sessionId ?? ''),
    });
    const init = fixtureLines('init-ok')[0] as string;
    p.push(init);
    p.push(init.replace('sess-1', 'sess-2'));
    assert.deepEqual(seen, ['sess-1']);
    assert.equal(p.summary().sessionId, 'sess-1');
  });

  it('ignores unknown event types', () => {
    const p = fresh();
    p.push('{"type":"stream_event","x":1}');
    assert.equal(p.summary().badLines, 0);
    assert.equal(p.summary().init, null);
  });

  it('reads the init plugins and skills in string or object form', () => {
    const p = fresh();
    p.push(
      '{"type":"system","subtype":"init","plugins":["a",{"name":"b"}],"skills":["a:x"],"permission_mode":"dontAsk"}',
    );
    const init = p.summary().init;
    assert.deepEqual(init?.plugins, ['a', 'b']);
    assert.deepEqual(init?.skills, ['a:x']);
    assert.equal(init?.permissionMode, 'dontAsk');
  });
});
