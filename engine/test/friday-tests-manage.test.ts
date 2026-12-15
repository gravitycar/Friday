import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { WorkClone } from '../scripts/friday-tests/git.js';
import {
  CleanupError,
  cleanup,
  deleteFixtureMr,
  listFixtureMrs,
  type FixtureMr,
} from '../scripts/friday-tests/manage.js';
import { syncMain } from '../scripts/friday-tests/seed.js';
import { GIT_ENV, fakeFixtureApi, makeBareRemote, remoteGit, testProjectSnapshot } from './support/fake-fixture-api.js';

const base = 'projects/mike.andersen%2Ffriday-tests/merge_requests';

async function addMr(api: ReturnType<typeof fakeFixtureApi>, source: string, labels: string): Promise<void> {
  await api.send('POST', base, { source_branch: source, target_branch: 'main', title: source, labels });
}

async function remoteWithBranches(...branches: string[]): Promise<string> {
  const remote = await makeBareRemote();
  const clone = await WorkClone.open(remote, undefined, GIT_ENV);
  try {
    await syncMain(clone, testProjectSnapshot());
    for (const b of branches) {
      await clone.checkout(b, { create: true, from: 'main' });
      await clone.writeFiles(new Map([['note.txt', b]]));
      await clone.commitAll(b);
      await clone.push(b);
      await clone.checkout('main');
    }
  } finally {
    await clone.dispose();
  }
  return remote;
}

describe('fixture management', () => {
  it('lists only open merge requests with the fixture label', async () => {
    const api = fakeFixtureApi();
    await addMr(api, 'fx/a-1', 'friday-fixture');
    await addMr(api, 'feature/x', 'other');
    const mrs = await listFixtureMrs(api);
    assert.deepEqual(
      mrs.map((m) => m.source_branch),
      ['fx/a-1'],
    );
  });

  it('refuses to delete a merge request without the label or the branch prefix', async () => {
    const api = fakeFixtureApi();
    const mr = (labels: string[], source: string): FixtureMr => ({
      iid: 1,
      title: 't',
      source_branch: source,
      target_branch: 'main',
      web_url: 'u',
      labels,
      detailed_merge_status: 'mergeable',
      has_conflicts: false,
    });
    await assert.rejects(deleteFixtureMr(api, mr([], 'fx/a')), /Refusing/);
    await assert.rejects(deleteFixtureMr(api, mr(['friday-fixture'], 'feature/x')), /Refusing/);
    assert.equal(api.calls.length, 0);
  });

  it('deletes merge requests in reverse order and removes fx branches but not main', async () => {
    const remote = await remoteWithBranches('fx/a-1', 'fx/b-1');
    const api = fakeFixtureApi();
    await addMr(api, 'fx/a-1', 'friday-fixture');
    await addMr(api, 'fx/b-1', 'friday-fixture');
    await cleanup({ api, remote, log: () => undefined, env: GIT_ENV });
    const deletes = api.calls.filter((c) => c.method === 'DELETE').map((c) => c.path.split('/').pop());
    assert.deepEqual(deletes, ['2', '1']);
    const refs = (await remoteGit(remote, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])).trim();
    assert.equal(refs, 'main');
  });

  it('refuses to delete main from a work clone', async () => {
    const remote = await remoteWithBranches();
    const clone = await WorkClone.open(remote, undefined, GIT_ENV);
    try {
      await assert.rejects(clone.deleteRemoteBranch('main'), /Refusing/);
    } finally {
      await clone.dispose();
    }
  });

  it('continues past one failure and reports it', async () => {
    const remote = await remoteWithBranches('fx/a-1', 'fx/b-1');
    const api = fakeFixtureApi({ failDelete: new Set([2]) });
    await addMr(api, 'fx/a-1', 'friday-fixture');
    await addMr(api, 'fx/b-1', 'friday-fixture');
    await assert.rejects(cleanup({ api, remote, log: () => undefined, env: GIT_ENV }), (e: CleanupError) => {
      assert.equal(e.failures.length, 1);
      return true;
    });
    assert.equal(api.mrs.length, 1);
  });

  it('leaves merge requests and branches that lack the label or the prefix alone', async () => {
    const remote = await remoteWithBranches('fx/a-1', 'feature/keep', 'fx/unlabelled-1');
    const api = fakeFixtureApi();
    await addMr(api, 'fx/a-1', 'friday-fixture');
    await addMr(api, 'feature/keep', 'friday-fixture');
    await addMr(api, 'fx/unlabelled-1', 'other');
    await assert.rejects(cleanup({ api, remote, log: () => undefined, env: GIT_ENV }), CleanupError);
    const deletes = api.calls.filter((c) => c.method === 'DELETE');
    assert.deepEqual(
      deletes.map((c) => c.path),
      [`${base}/1`],
    );
    assert.deepEqual(
      api.mrs.map((m) => m.source_branch),
      ['feature/keep', 'fx/unlabelled-1'],
    );
    const refs = (await remoteGit(remote, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']))
      .split('\n')
      .filter(Boolean)
      .sort();
    assert.deepEqual(refs, ['feature/keep', 'main']);
  });

  it('sends only DELETE calls inside the fixture project and none to merge, approve or close', async () => {
    const remote = await remoteWithBranches('fx/a-1');
    const api = fakeFixtureApi();
    await addMr(api, 'fx/a-1', 'friday-fixture');
    api.calls.length = 0;
    await cleanup({ api, remote, log: () => undefined, env: GIT_ENV });
    for (const c of api.calls) {
      assert.ok(c.method === 'GET' || c.method === 'DELETE', c.method);
      assert.ok(c.path.startsWith('projects/mike.andersen%2Ffriday-tests/'), c.path);
      assert.doesNotMatch(c.path, /\/(merge|approve)(\?|\/|$)/);
      assert.ok(!JSON.stringify(c.body ?? {}).includes('state_event'));
    }
  });

  it('removes the merge requests before failing on an unreachable remote', async () => {
    const remote = await remoteWithBranches('fx/a-1');
    const api = fakeFixtureApi();
    await addMr(api, 'fx/a-1', 'friday-fixture');
    const missing = `${remote}-gone`;
    await assert.rejects(cleanup({ api, remote: missing, log: () => undefined, env: GIT_ENV }));
    assert.equal(api.mrs.length, 0);
  });
});
