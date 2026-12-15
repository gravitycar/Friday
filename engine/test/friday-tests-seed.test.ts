import assert from 'node:assert/strict';
import fs from 'node:fs';
import { afterEach, describe, it } from 'node:test';
import { lastSeedPath } from '../scripts/friday-tests/config.js';
import { WorkClone } from '../scripts/friday-tests/git.js';
import { PreflightError } from '../scripts/friday-tests/project.js';
import { FixtureVerifyError, seed, syncMain, WAIT_MS } from '../scripts/friday-tests/seed.js';
import { lineOf } from '../scripts/friday-tests/snapshot.js';
import { DEFAULT_SET } from '../scripts/friday-tests/scenarios.js';
import { scanText, SCAN_RULES } from './support/repo-scan.js';
import {
  GIT_ENV,
  fakeFixtureApi,
  headResolver,
  makeBareRemote,
  remoteGit,
  seedDeps,
  testProjectSnapshot,
  type FakeOptions,
} from './support/fake-fixture-api.js';
import { restoreRoot, tempRoot } from './support/temp-root.js';

afterEach(() => restoreRoot());

async function bootstrapped(): Promise<string> {
  const remote = await makeBareRemote();
  const clone = await WorkClone.open(remote, undefined, GIT_ENV);
  try {
    await syncMain(clone, testProjectSnapshot());
  } finally {
    await clone.dispose();
  }
  return remote;
}

function apiFor(remote: string, extra: FakeOptions = {}): ReturnType<typeof fakeFixtureApi> {
  return fakeFixtureApi({
    headOf: headResolver(remote),
    stateFor: (branch) =>
      branch.includes('conflict')
        ? { has_conflicts: true, detailed_merge_status: 'conflict' }
        : branch.includes('behind-only')
          ? { has_conflicts: false, detailed_merge_status: 'need_rebase' }
          : { has_conflicts: false, detailed_merge_status: 'mergeable' },
    ...extra,
  });
}

const STAMP = '202612140930';

describe('fixture seed', () => {
  it('seeds the default set with branches, a moved main and labelled merge requests', async () => {
    tempRoot();
    const remote = await bootstrapped();
    const api = apiFor(remote);
    const seeded = await seed(DEFAULT_SET, seedDeps(api, remote));

    const branches = (await remoteGit(remote, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/fx']))
      .split('\n')
      .filter(Boolean);
    assert.deepEqual(branches.sort(), DEFAULT_SET.map((k) => `fx/${k}-${STAMP}`).sort());
    const log = (await remoteGit(remote, ['log', '--format=%s', 'main'])).trim().split('\n');
    assert.deepEqual(log, [`Move main ahead for fixtures ${STAMP}`, "Reset the synthetic project to Friday's copy"]);
    const moved = await remoteGit(remote, ['show', 'main:src/format.ts']);
    assert.ok(moved.includes('symbol'));

    const creates = api.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/merge_requests'));
    assert.equal(creates.length, 4);
    for (const c of creates) assert.equal((c.body as Record<string, unknown>)['labels'], 'friday-fixture');
    const reviewers = creates.map((c) => [
      (c.body as Record<string, unknown>)['source_branch'],
      (c.body as Record<string, unknown>)['reviewer_ids'],
    ]);
    assert.deepEqual(
      reviewers.filter(([, ids]) => (ids as number[]).length > 0),
      [[`fx/review-target-${STAMP}`, [7]]],
    );
    assert.equal(seeded.length, 4);
    const conflictFile = await remoteGit(remote, ['show', `fx/conflict-${STAMP}:src/pricing.ts`]);
    assert.ok(conflictFile.includes('const rate'));
  });

  it('puts the three comment-sorting threads on the right lines', async () => {
    tempRoot();
    const remote = await bootstrapped();
    const api = apiFor(remote);
    await seed(['comment-sorting'], seedDeps(api, remote));

    const posts = api.calls.filter((c) => c.path.endsWith('/discussions') && c.method === 'POST');
    assert.equal(posts.length, 3);
    const sku = await remoteGit(remote, ['show', `fx/comment-sorting-${STAMP}:src/sku.ts`]);
    const anchors = ['export function normalizeSku', "csv.split(',')", 'export function parseSkuList'];
    posts.forEach((p, i) => {
      const body = p.body as { body: string; position: Record<string, unknown> };
      assert.ok(body.body.startsWith('[friday-test]'));
      assert.equal(body.position['new_line'], lineOf(sku, anchors[i] as string, 'sku'));
      assert.equal(body.position['head_sha'], api.mrs[0]?.diff_refs?.head_sha);
    });
    assert.equal(posts[0] && (posts[0].body as { position: Record<string, unknown> }).position['old_line'], 1);
    assert.equal((posts[2]?.body as { position: Record<string, unknown> }).position['old_line'], undefined);
    const mainLog = (await remoteGit(remote, ['log', '--format=%s', 'main'])).trim().split('\n');
    assert.equal(mainLog.length, 1);
  });

  it('writes the last-seed record privately', async () => {
    tempRoot();
    const remote = await bootstrapped();
    await seed(DEFAULT_SET, seedDeps(apiFor(remote), remote));
    const file = lastSeedPath();
    const record = JSON.parse(fs.readFileSync(file, 'utf8')) as { stamp: string; mrs: unknown[] };
    assert.equal(record.mrs.length, 4);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  });

  it('makes no reset commit when main already matches', async () => {
    tempRoot();
    const remote = await bootstrapped();
    const before = (await remoteGit(remote, ['rev-parse', 'main'])).trim();
    await seed(['review-target'], seedDeps(apiFor(remote), remote));
    assert.equal((await remoteGit(remote, ['rev-parse', 'main'])).trim(), before);
  });

  it('refuses while fixture merge requests are open unless told to keep them', async () => {
    tempRoot();
    const remote = await bootstrapped();
    const api = apiFor(remote);
    await seed(['review-target'], seedDeps(api, remote));
    const pushes = (await remoteGit(remote, ['for-each-ref', 'refs/heads'])).split('\n').length;
    await assert.rejects(seed(['review-target'], seedDeps(api, remote)), /still open/);
    assert.equal((await remoteGit(remote, ['for-each-ref', 'refs/heads'])).split('\n').length, pushes);
    await seed(['review-target'], seedDeps(api, remote, { now: () => new Date('2026-12-14T10:00:00Z') }), {
      keepOld: true,
    });
    assert.equal(api.mrs.length, 2);
  });

  it('tells Mike to bootstrap when the merge method is wrong or the project is empty', async () => {
    tempRoot();
    const remote = await bootstrapped();
    const wrong = apiFor(remote, { project: { merge_method: 'merge' } });
    await assert.rejects(seed(['review-target'], seedDeps(wrong, remote)), PreflightError);
    const empty = await makeBareRemote();
    await assert.rejects(seed(['review-target'], seedDeps(apiFor(empty), empty)), /bootstrap/);
  });

  it('reports a conflict GitLab did not see and keeps the merge requests', async () => {
    tempRoot();
    const remote = await bootstrapped();
    const api = apiFor(remote, { stateFor: () => ({ has_conflicts: false, detailed_merge_status: 'mergeable' }) });
    await assert.rejects(seed(['conflict'], seedDeps(api, remote)), (e: FixtureVerifyError) => {
      assert.ok(e.problems.some((p) => p.includes('conflict')));
      return true;
    });
    assert.equal(api.mrs.length, 1);
  });

  it('reports a merge request that never settles', async () => {
    tempRoot();
    const remote = await bootstrapped();
    const api = apiFor(remote, { neverSettle: true });
    const deps = seedDeps(api, remote);
    await assert.rejects(seed(['review-target'], deps), (e: FixtureVerifyError) => {
      assert.ok(e.problems[0]?.includes(`${WAIT_MS / 1000} s`));
      return true;
    });
  });

  it('reports a thread that is not resolvable', async () => {
    tempRoot();
    const remote = await bootstrapped();
    const api = apiFor(remote, { individualNote: true });
    await assert.rejects(seed(['comment-sorting'], seedDeps(api, remote)), /resolvable/);
  });

  it('seeds a stacked merge request on top of the conflict branch', async () => {
    tempRoot();
    const remote = await bootstrapped();
    const api = apiFor(remote, {
      stateFor: (b) =>
        b.includes('conflict')
          ? { has_conflicts: true, detailed_merge_status: 'conflict' }
          : { has_conflicts: false, detailed_merge_status: 'mergeable' },
    });
    const seeded = await seed(['stacked'], seedDeps(api, remote));
    assert.deepEqual(
      seeded.map((s) => s.scenario),
      ['conflict', 'stacked'],
    );
    assert.equal(seeded[1]?.target, `fx/conflict-${STAMP}`);
  });

  it('reports a behind-only merge request GitLab does not see as needing a rebase', async () => {
    tempRoot();
    const remote = await bootstrapped();
    const api = apiFor(remote, { stateFor: () => ({ has_conflicts: false, detailed_merge_status: 'mergeable' }) });
    await assert.rejects(seed(['behind-only'], seedDeps(api, remote)), (e: FixtureVerifyError) => {
      assert.ok(e.problems.some((p) => p.includes('need_rebase')));
      return true;
    });
    assert.equal(api.mrs.length, 1);
  });

  it('reports a conflict that appears on a merge request that should not have one', async () => {
    tempRoot();
    const remote = await bootstrapped();
    const api = apiFor(remote, { stateFor: () => ({ has_conflicts: true, detailed_merge_status: 'conflict' }) });
    await assert.rejects(seed(['review-target'], seedDeps(api, remote)), (e: FixtureVerifyError) => {
      assert.ok(e.problems.some((p) => p.includes('conflict state is true')));
      return true;
    });
  });

  it('reports the wrong number of open threads and lists every problem together', async () => {
    tempRoot();
    const remote = await bootstrapped();
    const real = apiFor(remote, { stateFor: () => ({ has_conflicts: false, detailed_merge_status: 'mergeable' }) });
    const api = {
      ...real,
      get: real.get.bind(real),
      send: real.send.bind(real),
      getAll: <T>(p: string): Promise<T[]> =>
        p.includes('/discussions') ? Promise.resolve([] as T[]) : real.getAll<T>(p),
    };
    await assert.rejects(seed(['comment-sorting', 'conflict'], seedDeps(api, remote)), (e: FixtureVerifyError) => {
      assert.ok(e.problems.some((p) => p.includes('0 open threads, expected 3')));
      assert.ok(e.problems.some((p) => p.includes('conflict state is false')));
      assert.ok(e.problems.length >= 2);
      return true;
    });
    assert.equal(real.mrs.length, 2);
  });

  it('reports a review target that lost Mike as reviewer', async () => {
    tempRoot();
    const remote = await bootstrapped();
    const real = apiFor(remote);
    const api = {
      ...real,
      getAll: real.getAll.bind(real),
      send: <T>(m: 'POST' | 'PUT' | 'DELETE', p: string, body?: object): Promise<T | null> =>
        real.send<T>(m, p, m === 'POST' && p.endsWith('/merge_requests') ? { ...body, reviewer_ids: [] } : body),
      get: real.get.bind(real),
    };
    await assert.rejects(seed(['review-target'], seedDeps(api, remote)), /reviewer state is false/);
  });

  it('never pushes a force or touches a branch outside the fx prefix', async () => {
    tempRoot();
    const remote = await bootstrapped();
    const api = apiFor(remote);
    await seed(DEFAULT_SET, seedDeps(api, remote));
    const refs = (await remoteGit(remote, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']))
      .split('\n')
      .filter(Boolean);
    assert.ok(
      refs.every((r) => r === 'main' || r.startsWith('fx/')),
      refs.join(','),
    );
    const log = (await remoteGit(remote, ['log', '--format=%s', 'main'])).split('\n').filter(Boolean);
    assert.equal(log.length, 2);
  });

  it('never calls a forbidden endpoint', async () => {
    tempRoot();
    const remote = await bootstrapped();
    const api = apiFor(remote);
    await seed(DEFAULT_SET, seedDeps(api, remote));
    const mergeWord = ['mer', 'ge'].join('');
    const approveWord = ['appr', 'ove'].join('');
    const stateEvent = ['state', 'event'].join('_');
    for (const call of api.calls) {
      const text = `${call.method} ${call.path} ${JSON.stringify(call.body ?? {})}`;
      assert.deepEqual(scanText('call', text, SCAN_RULES), [], text);
      assert.ok(!new RegExp(`/(${mergeWord}|${approveWord})(\\?|/|$)`).test(call.path), call.path);
      assert.ok(!text.includes(stateEvent), text);
    }
  });
});
