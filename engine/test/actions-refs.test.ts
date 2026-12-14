import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { cutTarget, formatMrRef, parseMrRef, sameMrRef, targets } from '../src/actions/refs.js';

const ref = { project: 'metarouter/ion', iid: 4657 };

describe('parseMrRef', () => {
  it('parses a project path and iid', () => {
    assert.deepEqual(parseMrRef('metarouter/ion!4657'), ref);
    assert.deepEqual(parseMrRef('a/b/c.d-e_f!1'), { project: 'a/b/c.d-e_f', iid: 1 });
  });

  it('formats back to the same text', () => {
    assert.equal(formatMrRef(ref), 'metarouter/ion!4657');
  });

  for (const bad of ['ion!4657', 'a/b!0', 'a/b!12x', 'sc-47293', '', 'a/b!', 'a/b!01', 'a/b!12345678901', ' a/b!1']) {
    it(`returns null for ${JSON.stringify(bad)}`, () => {
      assert.equal(parseMrRef(bad), null);
    });
  }
});

describe('sameMrRef', () => {
  it('ignores the case of the project path', () => {
    assert.ok(sameMrRef('Metarouter/Ion!4657', 'metarouter/ion!4657'));
  });

  it('differs on iid or project', () => {
    assert.ok(!sameMrRef('metarouter/ion!4658', 'metarouter/ion!4657'));
    assert.ok(!sameMrRef('metarouter/roost!4657', 'metarouter/ion!4657'));
  });

  it('is false when either side is not an MR ref', () => {
    assert.ok(!sameMrRef('sc-47293', 'sc-47293'));
    assert.ok(!sameMrRef('metarouter/ion!4657', 'sc-1'));
  });
});

describe('targets', () => {
  it('builds the target strings', () => {
    assert.equal(targets.thread(ref, '6a9c'), 'metarouter/ion!4657 thread 6a9c');
    assert.equal(targets.note(ref, 91), 'metarouter/ion!4657 note 91');
    assert.equal(targets.line(ref, 'src/a.ts', 'new', 12), 'metarouter/ion!4657 src/a.ts:12 (new)');
    assert.equal(targets.line(ref, 'src/a.ts', 'old', 3), 'metarouter/ion!4657 src/a.ts:3 (old)');
    assert.equal(targets.mr(ref), 'metarouter/ion!4657');
    assert.equal(targets.ciJob(ref, 'unit-tests', 88123), 'metarouter/ion!4657 job unit-tests (88123)');
  });

  it('cuts a long file path to 300 characters and keeps the suffix', () => {
    const t = targets.line(ref, 'x'.repeat(900), 'new', 12);
    assert.equal(t.length, 300);
    assert.ok(t.endsWith('…:12 (new)'));
  });

  it('cuts a long job name to 300 characters', () => {
    const t = targets.ciJob(ref, 'j'.repeat(900), 5);
    assert.equal(t.length, 300);
    assert.ok(t.endsWith('… (5)'));
  });

  it('cutTarget leaves short text and trims long text with an ellipsis', () => {
    assert.equal(cutTarget('short'), 'short');
    assert.equal(cutTarget('y'.repeat(300)).length, 300);
    const cut = cutTarget('y'.repeat(301));
    assert.equal(cut.length, 300);
    assert.ok(cut.endsWith('…'));
  });
});
