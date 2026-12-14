import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MergeRefusedError, WriteRefusedError } from '../src/gitlab/errors.js';
import { ALLOWED_WRITES, assertWriteAllowed } from '../src/gitlab/write-guard.js';

const mr = 'projects/a%2Fb/merge_requests/5';

describe('write guard', () => {
  it('returns the endpoint name for each allowed write', () => {
    const cases: [string, string, string][] = [
      ['POST', `${mr}/discussions/ab12/notes`, 'reply_to_thread'],
      ['PUT', `${mr}/discussions/ab12`, 'resolve_thread'],
      ['POST', `${mr}/notes/7/award_emoji`, 'award_emoji'],
      ['POST', `${mr}/discussions`, 'post_review_note'],
      ['POST', `${mr}/notes`, 'post_mr_comment'],
      ['POST', 'projects/a%2Fb/jobs/9/retry', 'retry_job'],
      ['PUT', `${mr}/rebase`, 'rebase_mr'],
    ];
    for (const [method, path, endpoint] of cases) assert.equal(assertWriteAllowed(method, path, {}), endpoint);
    assert.equal(cases.length, ALLOWED_WRITES.length);
  });

  it('refuses merge, merge-ref, cancel, approve and unapprove routes', () => {
    const word = (...parts: string[]): string => parts.join('');
    for (const tail of [
      word('mer', 'ge'),
      word('merge', '_ref'),
      word('cancel_merge_when_pipeline', '_succeeds'),
      word('appr', 'ove'),
      word('unappr', 'ove'),
      'approvals',
    ]) {
      assert.throws(() => assertWriteAllowed('PUT', `${mr}/${tail}`), MergeRefusedError, tail);
      assert.throws(() => assertWriteAllowed('POST', `${mr}/${tail}?x=1`), MergeRefusedError, tail);
    }
  });

  it('refuses a close request and the auto-merge keys in body or query', () => {
    assert.throws(() => assertWriteAllowed('PUT', mr, { state_event: 'close' }), MergeRefusedError);
    for (const key of [
      'merge_when_pipeline_succeeds',
      'auto_merge',
      'auto_merge_strategy',
      'should_remove_source_branch',
    ]) {
      assert.throws(() => assertWriteAllowed('POST', `${mr}/notes`, { nested: [{ [key]: true }] }), MergeRefusedError);
      assert.throws(() => assertWriteAllowed('POST', `${mr}/notes?${key}=true`), MergeRefusedError);
    }
  });

  it('does not check body text', () => {
    assert.equal(assertWriteAllowed('POST', `${mr}/notes`, { body: 'please set auto_merge: true' }), 'post_mr_comment');
  });

  it('refuses writes that are not on the list', () => {
    assert.throws(() => assertWriteAllowed('PUT', mr, { title: 'x' }), WriteRefusedError);
    assert.throws(() => assertWriteAllowed('POST', 'projects/a%2Fb/jobs/9/play'), WriteRefusedError);
    assert.throws(() => assertWriteAllowed('POST', 'projects/a%2Fb/merge_requests'), WriteRefusedError);
    assert.throws(() => assertWriteAllowed('PUT', `${mr}/notes`), WriteRefusedError);
    assert.throws(() => assertWriteAllowed('DELETE', mr), WriteRefusedError);
    assert.throws(() => assertWriteAllowed('PATCH', mr), WriteRefusedError);
  });

  it('lets no allowed pattern reach merge state', () => {
    for (const path of ['projects/a%2Fb/merge_requests/5/merge', 'projects/a%2Fb/merge_requests/5/approve', mr]) {
      for (const w of ALLOWED_WRITES) assert.equal(w.path.test(path), false, `${w.endpoint} ${path}`);
    }
  });
});
