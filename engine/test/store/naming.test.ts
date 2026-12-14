import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { InvalidTaskInputError, FieldTooLongError } from '../../src/store/errors.js';
import { checkText, newHandle, shortRef, taskName } from '../../src/store/naming.js';

describe('task naming', () => {
  it('builds a name from the job label, short ref and subject', () => {
    assert.equal(
      taskName({ job: 'rebases', ref: 'metarouter/ion!4657', subject: 'archive server' }),
      'Rebase ion!4657, archive server',
    );
  });
  it('uses a label override', () => {
    assert.equal(
      taskName({ job: 'mr-comments', ref: 'metarouter/ion!4702', subject: 'null check', label: 'Fix threads' }),
      'Fix threads ion!4702, null check',
    );
  });
  it('keeps story refs unchanged', () => {
    assert.equal(shortRef('sc-47293'), 'sc-47293');
  });
  it('collapses whitespace and cuts long subjects', () => {
    assert.match(taskName({ job: 'ad-hoc', ref: 'sc-1', subject: 'a\n b' }), /, a b$/);
    const long = taskName({ job: 'ad-hoc', ref: 'sc-1', subject: 'x'.repeat(100) });
    const subject = long.split(', ')[1] as string;
    assert.equal(Array.from(subject).length, 80);
    assert.ok(subject.endsWith('…'));
  });
  it('rejects an empty subject', () => {
    assert.throws(() => taskName({ job: 'ad-hoc', ref: 'sc-1', subject: ' ' }), InvalidTaskInputError);
  });
  it('makes distinct well-formed handles', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      const h = newHandle();
      assert.match(h, /^tk_[a-z2-7]{16}$/);
      seen.add(h);
    }
    assert.equal(seen.size, 1000);
  });
  it('limits the prompt in bytes', () => {
    assert.throws(() => checkText('prompt', 'é'.repeat(600_000)), FieldTooLongError);
  });
});
