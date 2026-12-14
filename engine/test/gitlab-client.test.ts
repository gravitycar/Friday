import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  GitLabAuthError,
  GitLabHttpError,
  GitLabNotFoundError,
  GitLabPaginationError,
  GitLabRateLimitedError,
  GitLabResponseError,
  InvalidApiPathError,
} from '../src/gitlab/errors.js';
import { GitLabClient } from '../src/gitlab/client.js';
import { RateGate } from '../src/gitlab/rate-gate.js';
import {
  currentUser,
  discussions,
  hasConflict,
  logTail,
  mrDetail,
  newestByName,
  openMrsByAuthor,
  pipelineJobs,
} from '../src/gitlab/queries.js';
import { FakeGitLab, FakeRouteMissing, fakeClient } from './support/fake-gitlab.js';
import type { Job } from '../src/gitlab/types.js';

function clock(): { gate: RateGate; sleeps: number[] } {
  let now = 1_000_000;
  const sleeps: number[] = [];
  const gate = new RateGate({
    now: () => now,
    sleep: (ms) => {
      sleeps.push(ms);
      now += ms;
      return Promise.resolve();
    },
  });
  return { gate, sleeps };
}

const mrBody = { iid: 5, sha: 'abc', source_branch: 's', target_branch: 't', author: { id: 1, username: 'm' } };

describe('rate limiting', () => {
  it('waits for Retry-After then returns the result', async () => {
    const { gate, sleeps } = clock();
    let n = 0;
    const fake = new FakeGitLab([
      ['GET ^user$', () => (n++ === 0 ? FakeGitLab.reply(429, '', { 'retry-after': '7' }) : { id: 1 })],
    ]);
    assert.deepEqual(await fakeClient(fake, { gate }).get('user'), { id: 1 });
    assert.deepEqual(sleeps, [7000]);
  });
  it('waits 60 seconds when there is no header', async () => {
    const { gate, sleeps } = clock();
    let n = 0;
    const fake = new FakeGitLab([['GET ^user$', () => (n++ === 0 ? FakeGitLab.reply(429) : {})]]);
    await fakeClient(fake, { gate }).get('user');
    assert.deepEqual(sleeps, [60_000]);
  });
  it('fails at once for a long wait and sends nothing more', async () => {
    const { gate } = clock();
    const fake = new FakeGitLab([['GET ^user$', () => FakeGitLab.reply(429, '', { 'retry-after': '3600' })]]);
    const client = fakeClient(fake, { gate });
    await assert.rejects(client.get('user'), GitLabRateLimitedError);
    await assert.rejects(client.get('user'), GitLabRateLimitedError);
    assert.equal(fake.calls.length, 1);
  });
  it('stops after the retry limit', async () => {
    const { gate } = clock();
    const fake = new FakeGitLab([['GET ^user$', () => FakeGitLab.reply(429, '', { 'retry-after': '1' })]]);
    await assert.rejects(fakeClient(fake, { gate }).get('user'), GitLabRateLimitedError);
    assert.equal(fake.calls.length, 4);
  });
});

describe('client behavior', () => {
  it('pages through a list', async () => {
    const items = Array.from({ length: 230 }, (_, i) => i);
    const fake = new FakeGitLab([['GET ^things$', () => items]], { pageSize: 100 });
    assert.equal((await fakeClient(fake).getAll('things')).length, 230);
    assert.equal(fake.calls.length, 3);
  });
  it('fails past the page cap', async () => {
    const fake = new FakeGitLab([['GET ^things$', () => Array.from({ length: 300 }, (_, i) => i)]], { pageSize: 100 });
    await assert.rejects(fakeClient(fake).getAll('things', {}, { maxPages: 2 }), GitLabPaginationError);
  });
  it('maps statuses to typed errors', async () => {
    const fake = new FakeGitLab([
      ['GET ^a$', () => FakeGitLab.reply(401)],
      ['GET ^b$', () => FakeGitLab.reply(404)],
      ['GET ^c$', () => FakeGitLab.reply(500, 'boom')],
      ['GET ^d$', () => FakeGitLab.reply(200, undefined)],
    ]);
    const c = fakeClient(fake);
    await assert.rejects(c.get('a'), GitLabAuthError);
    await assert.rejects(c.get('b'), GitLabNotFoundError);
    await assert.rejects(c.get('c'), (e: unknown) => e instanceof GitLabHttpError && e.status === 500);
    assert.equal(await c.get('d'), null);
  });
  it('rejects a body that is not JSON', async () => {
    const fake = new FakeGitLab([['GET ^a$', () => ({ status: 200, text: '<html>' })]]);
    await assert.rejects(fakeClient(fake).get('a'), GitLabResponseError);
  });
  it('gives a reader with no write method and refuses hostile paths', async () => {
    const fake = new FakeGitLab([]);
    const reader = new GitLabClient({ transport: fake }).reader();
    assert.deepEqual(Object.keys(reader).sort(), ['get', 'getAll', 'getText']);
    await assert.rejects(reader.get('../../oauth/token'), InvalidApiPathError);
    await assert.rejects(reader.get('https://evil.example/x'), InvalidApiPathError);
    assert.equal(fake.calls.length, 0);
  });
  it('names the path of an unmatched fake request', async () => {
    await assert.rejects(fakeClient(new FakeGitLab([])).get('nothing'), FakeRouteMissing);
  });
  it('sends an allowed write and refuses a merge before any call', async () => {
    const fake = new FakeGitLab([['POST notes$', () => ({ id: 1 })]]);
    const c = fakeClient(fake);
    await c.write('POST', 'projects/a%2Fb/merge_requests/5/notes', { body: 'hi' });
    assert.equal(fake.writes().length, 1);
    await assert.rejects(c.write('PUT', 'projects/a%2Fb/merge_requests/5/' + 'merge'));
    assert.equal(fake.writes().length, 1);
  });
});

describe('queries', () => {
  it('lists the author MRs, drafts included, and checks the shape', async () => {
    const fake = new FakeGitLab([['GET merge_requests$', () => [{ ...mrBody, draft: true }]]]);
    const list = await openMrsByAuthor(fakeClient(fake), 'metarouter/ion', 1);
    assert.equal(list.length, 1);
    const call = fake.calls[0];
    assert.equal(call?.path, 'projects/metarouter%2Fion/merge_requests');
    assert.deepEqual(
      call?.query.filter(([k]) => k === 'author_id' || k === 'state'),
      [
        ['state', 'opened'],
        ['author_id', '1'],
      ],
    );
    const bad = new FakeGitLab([['GET merge_requests$', () => [{ iid: 1 }]]]);
    await assert.rejects(openMrsByAuthor(fakeClient(bad), 'a/b', 1), /sha/);
  });
  it('asks for the rebase flag on the MR detail', async () => {
    const fake = new FakeGitLab([['GET merge_requests/5$', () => mrBody]]);
    await mrDetail(fakeClient(fake), 'a/b', 5, { includeRebaseInProgress: true });
    assert.deepEqual(fake.calls[0]?.query, [['include_rebase_in_progress', 'true']]);
  });
  it('includes retried jobs and keeps the newest by name', async () => {
    const fake = new FakeGitLab([['GET pipelines/3/jobs$', () => []]]);
    await pipelineJobs(fakeClient(fake), 'a/b', 3);
    assert.ok(fake.calls[0]?.query.some(([k, v]) => k === 'include_retried' && v === 'true'));
    const jobs = [
      { id: 1, name: 'x' },
      { id: 2, name: 'x' },
    ] as Job[];
    assert.equal(newestByName(jobs).get('x')?.id, 2);
  });
  it('cuts a log at a line start and keeps the end', () => {
    assert.equal(logTail('aaa\nbbb\nccc', 6), 'ccc');
    assert.equal(logTail('short', 100), 'short');
  });
  it('detects conflicts', () => {
    assert.equal(hasConflict({ has_conflicts: true, detailed_merge_status: 'x' }), true);
    assert.equal(hasConflict({ has_conflicts: false, detailed_merge_status: 'conflict' }), true);
    assert.equal(hasConflict({ has_conflicts: false, detailed_merge_status: 'need_rebase' }), false);
  });
  it('never writes', async () => {
    const fake = new FakeGitLab([
      ['GET ^user$', () => ({ id: 1, username: 'm' })],
      ['GET discussions$', () => []],
    ]);
    const c = fakeClient(fake);
    await currentUser(c);
    await discussions(c, 'a/b', 5);
    assert.equal(fake.writes().length, 0);
  });
});

describe('rate gate sharing', () => {
  it('holds a second call inside the block window until the unblock time', async () => {
    const { gate, sleeps } = clock();
    gate.blockFor(5000);
    const fake = new FakeGitLab([['GET ^user$', () => ({ id: 1 })]]);
    await fakeClient(fake, { gate }).get('user');
    assert.deepEqual(sleeps, [5000]);
    assert.equal(fake.calls.length, 1);
  });
  it('waits for the HTTP-date Retry-After', async () => {
    const { gate, sleeps } = clock();
    let n = 0;
    const date = new Date(1_000_000 + 9000).toUTCString();
    const fake = new FakeGitLab([
      ['GET ^user$', () => (n++ === 0 ? FakeGitLab.reply(429, '', { 'retry-after': date }) : {})],
    ]);
    await fakeClient(fake, { gate }).get('user');
    assert.equal(sleeps.length, 1);
    assert.ok(sleeps[0] !== undefined && sleeps[0] >= 8000 && sleeps[0] <= 9000);
  });
  it('keeps waiting when another call extends the block during the sleep', async () => {
    let now = 0;
    const slept: number[] = [];
    const gate = new RateGate({
      now: () => now,
      sleep: (ms) => {
        slept.push(ms);
        now += ms;
        if (slept.length === 1) gate.blockFor(4000);
        return Promise.resolve();
      },
    });
    gate.blockFor(1000);
    await gate.wait();
    assert.deepEqual(slept, [1000, 4000]);
    assert.equal(gate.blockedUntil(), null);
  });
});
