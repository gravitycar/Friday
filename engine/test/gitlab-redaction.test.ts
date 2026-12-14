import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { GitLabClient } from '../src/gitlab/client.js';
import { GitLabHttpError, GitLabResponseError } from '../src/gitlab/errors.js';
import type { GitLabTransport, TransportResponse } from '../src/gitlab/transport.js';
import { createLogger, redactString } from '../src/log.js';

const GLPAT = 'glpat-abcdefghijklmnopqrstuv'; // gitleaks:allow
const ENGINE_TOKEN = 'plainsecret'; // gitleaks:allow

function clientAnswering(res: Partial<TransportResponse>, knownToken?: string): GitLabClient {
  const transport: GitLabTransport = {
    send: () => Promise.resolve({ status: 200, headers: {}, body: '', ...res }),
    knownToken: () => knownToken,
  };
  return new GitLabClient({ transport, maxRateLimitRetries: 0 });
}

async function messageOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error('expected a rejection');
}

describe('redactString', () => {
  it('replaces glpat- token shapes anywhere in a string', () => {
    const out = redactString(`a ${GLPAT} b ${GLPAT}`);
    assert.equal(out, 'a [redacted] b [redacted]');
  });

  it('leaves text without a token unchanged', () => {
    assert.equal(redactString('nothing here glpat-short'), 'nothing here glpat-short');
  });

  it('is what the logger uses to redact string values', () => {
    const lines: string[] = [];
    const log = createLogger({ name: 'test', sink: (l) => lines.push(l) });
    log.info('got', { text: `x ${GLPAT}` });
    const joined = lines.join('\n');
    assert.ok(!joined.includes(GLPAT));
    assert.ok(joined.includes(redactString(`x ${GLPAT}`)));
  });
});

describe('GitLabHttpError', () => {
  it('redacts a token in the excerpt at construction', () => {
    const err = new GitLabHttpError(500, 'GET', 'a', `bad ${GLPAT}`);
    assert.ok(!err.message.includes(GLPAT), err.message);
    assert.ok(err.message.includes('[redacted]'));
  });
});

describe('GitLab client excerpt', () => {
  it('masks the engine token even when it is not glpat- shaped', async () => {
    const client = clientAnswering({ status: 500, body: `echo ${ENGINE_TOKEN} end` }, ENGINE_TOKEN);
    const msg = await messageOf(client.get('a'));
    assert.ok(!msg.includes(ENGINE_TOKEN), msg);
    assert.ok(msg.includes('echo [redacted] end'), msg);
  });

  it('redacts glpat- shapes without a known token', async () => {
    const client = clientAnswering({ status: 403, body: `denied ${GLPAT}` });
    const msg = await messageOf(client.get('a'));
    assert.ok(!msg.includes('glpat-'), msg);
  });

  it('redacts before slicing so a token cut at the 200 boundary cannot leak', async () => {
    const body = `${'x'.repeat(190)}${GLPAT}`;
    const client = clientAnswering({ status: 500, body });
    const msg = await messageOf(client.get('a'));
    assert.ok(!msg.includes('glpat'), msg);
    assert.ok(msg.endsWith(`${'x'.repeat(190)}[redacted]`), msg);
  });

  it('slices the redacted excerpt to 200 characters', async () => {
    const client = clientAnswering({ status: 500, body: 'y'.repeat(500) });
    const msg = await messageOf(client.get('a'));
    assert.ok(msg.endsWith(`: ${'y'.repeat(200)}`), msg);
  });

  it('redacts the engine token in a non-JSON success body error', async () => {
    const client = clientAnswering({ status: 200, body: `<html>${ENGINE_TOKEN} ${GLPAT}</html>` }, ENGINE_TOKEN);
    const err = await client.get('a').then(
      () => null,
      (e: unknown) => e,
    );
    assert.ok(err instanceof GitLabResponseError);
    assert.ok(!err.message.includes(ENGINE_TOKEN), err.message);
    assert.ok(!err.message.includes('glpat-'), err.message);
  });
});
