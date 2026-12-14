import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  discussions,
  jobLog,
  logTail,
  mrPipelines,
  noteAwards,
  openMrsAsReviewer,
  openMrsByAuthor,
  projectPath,
  tokenInfo,
} from '../src/gitlab/queries.js';
import { FakeGitLab, fakeClient } from './support/fake-gitlab.js';

const mr = (iid: number, draft = false) => ({
  iid,
  sha: 'abc',
  draft,
  source_branch: 's',
  target_branch: 't',
  author: { id: 1, username: 'm' },
});

describe('gitlab read queries', () => {
  it('asks for reviewer MRs by reviewer id', async () => {
    const fake = new FakeGitLab([['GET merge_requests$', () => [mr(1), mr(2, true)]]]);
    const list = await openMrsAsReviewer(fakeClient(fake), 'metarouter/ion', 7);
    assert.equal(list.length, 2);
    assert.ok(fake.calls[0]?.query.some(([k, v]) => k === 'reviewer_id' && v === '7'));
    assert.ok(!fake.calls[0]?.query.some(([k]) => k === 'author_id' || k === 'wip' || k === 'draft'));
  });

  it('encodes the project path in every query', async () => {
    assert.equal(projectPath('metarouter/ion'), 'metarouter%2Fion');
    const fake = new FakeGitLab([], { unmatched: 'empty' });
    const c = fakeClient(fake);
    await openMrsByAuthor(c, 'metarouter/ion', 1);
    await mrPipelines(c, 'metarouter/ion', 5);
    await discussions(c, 'metarouter/ion', 5);
    await noteAwards(c, 'metarouter/ion', 5, 9);
    for (const call of fake.calls) assert.ok(call.path.startsWith('projects/metarouter%2Fion/'), call.path);
  });

  it('reads a job log as text from the trace path', async () => {
    const fake = new FakeGitLab([['GET jobs/9/trace$', () => 'line one\nline two']]);
    assert.equal(await jobLog(fakeClient(fake), 'a/b', 9), 'line one\nline two');
    assert.equal(fake.calls[0]?.accept, 'text');
  });

  it('keeps the end of a long log from a line start', () => {
    const log = Array.from({ length: 100 }, (_, i) => `line ${i}`).join('\n');
    const tail = logTail(log, 50);
    assert.ok(tail.length <= 50);
    assert.ok(log.endsWith(tail));
    assert.match(tail, /^line \d+/);
    assert.ok(tail.endsWith('line 99'));
  });

  it('pages through discussions and reads awards for a note', async () => {
    const items = Array.from({ length: 150 }, (_, i) => ({ id: String(i), individual_note: false, notes: [] }));
    const fake = new FakeGitLab(
      [
        ['GET discussions$', () => items],
        ['GET notes/9/award_emoji$', () => [{ id: 1, name: 'thumbsup', user: { id: 1, username: 'm' } }]],
      ],
      { pageSize: 100 },
    );
    const c = fakeClient(fake);
    assert.equal((await discussions(c, 'a/b', 5)).length, 150);
    assert.equal((await noteAwards(c, 'a/b', 5, 9))[0]?.name, 'thumbsup');
  });

  it('reads token info and sends no writes from any query', async () => {
    const fake = new FakeGitLab(
      [
        [
          'GET personal_access_tokens/self$',
          () => ({ id: 1, name: 'n', scopes: ['api'], active: true, expires_at: null }),
        ],
      ],
      { unmatched: 'empty' },
    );
    const c = fakeClient(fake);
    assert.deepEqual((await tokenInfo(c)).scopes, ['api']);
    await openMrsAsReviewer(c, 'a/b', 1);
    await mrPipelines(c, 'a/b', 1);
    await discussions(c, 'a/b', 1);
    assert.equal(fake.writes().length, 0);
  });
});
