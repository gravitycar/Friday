import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { OUTBOX_MAX_BYTES } from '../src/bartleby/protocol.js';
import { MAX_FINISH_NOTES, MAX_OUTBOX_ACTIONS, OutboxError, parseOutbox } from '../src/handback/outbox.js';

const note = { action: 'post_mr_comment', body: 'x' };

function problemOf(text: string): string {
  try {
    parseOutbox(text);
  } catch (err) {
    assert.ok(err instanceof OutboxError, String(err));
    return err.problem;
  }
  assert.fail('expected the outbox to be refused');
}

describe('parseOutbox', () => {
  it('parses requests and a finish entry', () => {
    const text = JSON.stringify({
      version: 1,
      actions: [note, { action: 'push_branch', branch: 'feat', commit: 'a'.repeat(40) }],
      finish: { status: 'done-auto', notes: 'all fixed' },
    });
    const out = parseOutbox(text);
    assert.equal(out.actions.length, 2);
    assert.deepEqual(out.finish, { status: 'done-auto', notes: 'all fixed' });
  });

  it('accepts an outbox with no finish entry', () => {
    assert.equal(parseOutbox('{"version":1,"actions":[]}').finish, undefined);
  });

  it('accepts exactly the action limit and the notes limit', () => {
    const actions = Array.from({ length: MAX_OUTBOX_ACTIONS }, () => note);
    const finish = { status: 'done-auto', notes: 'n'.repeat(MAX_FINISH_NOTES) };
    assert.equal(parseOutbox(JSON.stringify({ version: 1, actions, finish })).actions.length, MAX_OUTBOX_ACTIONS);
  });

  const refused: [string, string, RegExp][] = [
    ['text that is not JSON', '{', /is not valid JSON/],
    ['an empty file', '', /is not valid JSON/],
    ['a JSON array', '[]', /must be a JSON object/],
    ['a JSON string', '"x"', /must be a JSON object/],
    ['null', 'null', /must be a JSON object/],
    ['an unknown top-level key', '{"version":1,"actions":[],"run":"x"}', /unknown key "run"/],
    ['version 2', '{"version":2,"actions":[]}', /"version" must be 1/],
    ['a string version', '{"version":"1","actions":[]}', /"version" must be 1/],
    ['no version', '{"actions":[]}', /"version" must be 1/],
    ['no actions', '{"version":1}', /"actions" must be an array/],
    ['actions that is an object', '{"version":1,"actions":{}}', /"actions" must be an array/],
    [
      'more requests than the limit',
      JSON.stringify({ version: 1, actions: Array.from({ length: MAX_OUTBOX_ACTIONS + 1 }, () => note) }),
      /the limit is 50/,
    ],
    ['a request that is a string', '{"version":1,"actions":["post"]}', /request 1 must be an object/],
    ['a request that is an array', '{"version":1,"actions":[[]]}', /request 1 must be an object/],
    ['a request with no action name', '{"version":1,"actions":[{"body":"x"}]}', /request 1 has no "action"/],
    ['a request with a numeric action', '{"version":1,"actions":[{"action":5}]}', /request 1 has no "action"/],
    [
      'two pushes',
      JSON.stringify({
        version: 1,
        actions: [{ action: 'push_branch' }, { action: 'force_push_branch' }],
      }),
      /more than one push/,
    ],
    [
      'the same push twice',
      JSON.stringify({ version: 1, actions: [{ action: 'push_branch' }, { action: 'push_branch' }] }),
      /more than one push/,
    ],
    ['a finish that is a string', '{"version":1,"actions":[],"finish":"done"}', /"finish" must be an object/],
    [
      'a finish with an extra key',
      '{"version":1,"actions":[],"finish":{"status":"done-auto","notes":"","x":1}}',
      /unknown key "x"/,
    ],
    ['the status "done"', '{"version":1,"actions":[],"finish":{"status":"done","notes":""}}', /"finish.status"/],
    [
      'a finish with no notes',
      '{"version":1,"actions":[],"finish":{"status":"done-auto"}}',
      /"finish.notes" must be a string/,
    ],
    [
      'empty notes on needs feedback',
      '{"version":1,"actions":[],"finish":{"status":"needs feedback","notes":"  "}}',
      /must say what needs feedback/,
    ],
    [
      'notes over the limit',
      JSON.stringify({
        version: 1,
        actions: [],
        finish: { status: 'done-auto', notes: 'n'.repeat(MAX_FINISH_NOTES + 1) },
      }),
      /longer than 32000/,
    ],
  ];
  for (const [name, text, pattern] of refused) {
    it(`refuses ${name}`, () => {
      assert.match(problemOf(text), pattern);
    });
  }

  it('refuses text over the size limit before parsing it', () => {
    assert.match(problemOf(' '.repeat(OUTBOX_MAX_BYTES + 1)), /is larger than/);
  });

  it('counts the size in bytes, not characters', () => {
    const multibyte = 'é'.repeat(OUTBOX_MAX_BYTES / 2 + 1);
    assert.match(problemOf(multibyte), /is larger than/);
  });
});
