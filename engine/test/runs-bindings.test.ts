import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { RunBindings } from '../src/runs/bindings.js';

const issue = (b: RunBindings) => b.issue({ task: 'tk_1', runId: 1, job: 'reviews', runMode: 'live' });

describe('RunBindings finish notes', () => {
  it('starts with none and keeps the note given to markReported', () => {
    const b = new RunBindings();
    const bound = issue(b);
    assert.equal(b.resolve(bound.token)?.finishNotes, null);
    b.markReported(bound.token, 'Verdict: changes needed');
    assert.equal(b.resolve(bound.token)?.finishNotes, 'Verdict: changes needed');
    assert.equal(b.revoke(bound.token)?.finishNotes, 'Verdict: changes needed');
  });

  it('records a report without a note as null', () => {
    const b = new RunBindings();
    const bound = issue(b);
    b.markReported(bound.token);
    assert.equal(b.resolve(bound.token)?.reported, true);
    assert.equal(b.resolve(bound.token)?.finishNotes, null);
  });
});
