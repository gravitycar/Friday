import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it, mock } from 'node:test';
import { runGit } from '../src/workspace/git.js';
import { RESUME_RETENTION_DAYS, type TaskLookup } from '../src/workspace/work-folders.js';
import { PROJECT, handle, makeRig, type Rig } from './support/workspace-rig.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(() => {
  mock.restoreAll();
  restoreRoot();
});

const NOW = new Date('2026-12-14T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (d: number): string => new Date(NOW.getTime() - d * DAY).toISOString();
const MR = { project: PROJECT, iid: 7 };

const lookupOf =
  (m: Record<string, { closedAt: string | null }>): TaskLookup =>
  (h) =>
    m[h];

function rigAt(): Promise<Rig> {
  return makeRig({ now: () => NOW });
}

function worktreePath(rig: Rig, h: string): string {
  return path.join(rig.root, 'work', 'worktrees', h);
}

function parsed(rig: Rig): Record<string, unknown>[] {
  return rig.logs.map((l) => JSON.parse(l) as Record<string, unknown>);
}

async function taskRef(rig: Rig, h: string): Promise<string | null> {
  return rig.clones.withClone(PROJECT, (c) => c.revParse(`refs/friday/tasks/${h}`));
}

describe('retention', () => {
  it('is seven days', () => {
    assert.equal(RESUME_RETENTION_DAYS, 7);
  });

  it('keeps the folder of an open task however old', async () => {
    const rig = await rigAt();
    await rig.folders.prepareScratch(handle(0));
    const r = await rig.folders.sweep(lookupOf({ [handle(0)]: { closedAt: null } }));
    assert.deepEqual(r, { removed: [], kept: [handle(0)], failed: [] });
    assert.ok(fs.existsSync(path.join(rig.root, 'work', 'scratch', handle(0))));
  });

  it('keeps a folder closed six days ago', async () => {
    const rig = await rigAt();
    await rig.addMr(7, { 'a.txt': 'a' });
    await rig.folders.prepareMrWorktree(handle(0), MR);
    const r = await rig.folders.sweep(lookupOf({ [handle(0)]: { closedAt: daysAgo(6) } }));
    assert.deepEqual(r.kept, [handle(0)]);
    assert.ok(fs.existsSync(worktreePath(rig, handle(0))));
    assert.notEqual(await taskRef(rig, handle(0)), null);
  });

  it('removes a worktree closed eight days ago together with its task ref', async () => {
    const rig = await rigAt();
    await rig.addMr(7, { 'a.txt': 'a' });
    await rig.folders.prepareMrWorktree(handle(0), MR);
    const r = await rig.folders.sweep(lookupOf({ [handle(0)]: { closedAt: daysAgo(8) } }));
    assert.deepEqual(r, { removed: [handle(0)], kept: [], failed: [] });
    assert.equal(fs.existsSync(worktreePath(rig, handle(0))), false);
    assert.equal(await taskRef(rig, handle(0)), null);
    const list = await rig.clones.withClone(PROJECT, (c) => c.git(['worktree', 'list', '--porcelain']));
    assert.ok(!list.includes(handle(0)));
  });

  it('removes a scratch folder closed eight days ago', async () => {
    const rig = await rigAt();
    await rig.folders.prepareScratch(handle(0));
    const r = await rig.folders.sweep(lookupOf({ [handle(0)]: { closedAt: daysAgo(8) } }));
    assert.deepEqual(r.removed, [handle(0)]);
    assert.equal(fs.existsSync(path.join(rig.root, 'work', 'scratch', handle(0))), false);
  });

  it('keeps exactly seven days and removes one millisecond more', async () => {
    const rig = await rigAt();
    await rig.folders.prepareScratch(handle(0));
    await rig.folders.prepareScratch(handle(1));
    const r = await rig.folders.sweep(
      lookupOf({
        [handle(0)]: { closedAt: daysAgo(7) },
        [handle(1)]: { closedAt: new Date(NOW.getTime() - 7 * DAY - 1).toISOString() },
      }),
    );
    assert.deepEqual(r.kept, [handle(0)]);
    assert.deepEqual(r.removed, [handle(1)]);
  });

  it('keeps a folder whose closedAt is in the future', async () => {
    const rig = await rigAt();
    await rig.folders.prepareScratch(handle(0));
    const r = await rig.folders.sweep(lookupOf({ [handle(0)]: { closedAt: daysAgo(-3) } }));
    assert.deepEqual(r.kept, [handle(0)]);
  });

  it('honors a custom retention', async () => {
    const rig = await makeRig({ now: () => NOW, retentionDays: 1 });
    await rig.folders.prepareScratch(handle(0));
    const r = await rig.folders.sweep(lookupOf({ [handle(0)]: { closedAt: daysAgo(2) } }));
    assert.deepEqual(r.removed, [handle(0)]);
  });

  for (const bad of ['not-a-date', '', 'yesterday', '2026-13-45T00:00:00Z']) {
    it(`removes the folder when closedAt is unparseable (${JSON.stringify(bad)})`, async () => {
      const rig = await rigAt();
      await rig.folders.prepareScratch(handle(0));
      const r = await rig.folders.sweep(lookupOf({ [handle(0)]: { closedAt: bad } }));
      assert.deepEqual(r, { removed: [handle(0)], kept: [], failed: [] });
      assert.equal(fs.existsSync(path.join(rig.root, 'work', 'scratch', handle(0))), false);
    });
  }

  it('removes a folder whose task is unknown', async () => {
    const rig = await rigAt();
    await rig.addMr(7, { 'a.txt': 'a' });
    await rig.folders.prepareMrWorktree(handle(0), MR);
    const r = await rig.folders.sweep(() => undefined);
    assert.deepEqual(r.removed, [handle(0)]);
    assert.equal(await taskRef(rig, handle(0)), null);
  });

  it('keeps a leased folder closed thirty days ago', async () => {
    const rig = await rigAt();
    await rig.folders.prepareScratch(handle(0));
    const lease = rig.folders.lease(handle(0));
    const r = await rig.folders.sweep(lookupOf({ [handle(0)]: { closedAt: daysAgo(30) } }));
    assert.deepEqual(r, { removed: [], kept: [handle(0)], failed: [] });
    lease.release();
    const again = await rig.folders.sweep(lookupOf({ [handle(0)]: { closedAt: daysAgo(30) } }));
    assert.deepEqual(again.removed, [handle(0)]);
  });

  it('keeps a folder that is not a task folder and reports it', async () => {
    const rig = await rigAt();
    await rig.folders.init();
    const foreign = path.join(rig.root, 'work', 'worktrees', 'notes');
    fs.mkdirSync(foreign);
    fs.writeFileSync(path.join(foreign, 'mine.txt'), 'x');
    const r = await rig.folders.sweep(() => undefined);
    assert.deepEqual(r.removed, []);
    assert.deepEqual(r.kept, ['notes']);
    assert.deepEqual(r.failed, [{ name: 'notes', error: 'not a Friday task folder' }]);
    assert.ok(fs.existsSync(path.join(foreign, 'mine.txt')));
  });

  it('judges each folder on its own task', async () => {
    const rig = await rigAt();
    for (const n of [0, 1, 2, 3]) await rig.folders.prepareScratch(handle(n));
    const r = await rig.folders.sweep(
      lookupOf({
        [handle(0)]: { closedAt: null },
        [handle(1)]: { closedAt: daysAgo(10) },
        [handle(2)]: { closedAt: daysAgo(1) },
      }),
    );
    assert.deepEqual(r.kept, [handle(0), handle(2)]);
    assert.deepEqual(r.removed, [handle(1), handle(3)]);
  });
});

describe('failures', () => {
  it('goes on after one folder fails and reports the failure and logs an error', async () => {
    const rig = await rigAt();
    await rig.folders.prepareScratch(handle(0));
    await rig.folders.prepareScratch(handle(1));
    const real = fs.promises.rm.bind(fs.promises);
    mock.method(fs.promises, 'rm', (p: fs.PathLike, o?: fs.RmOptions) =>
      String(p).endsWith(handle(0)) ? Promise.reject(new Error('disk says no')) : real(p, o),
    );
    const r = await rig.folders.sweep(() => undefined);
    mock.restoreAll();
    assert.deepEqual(r.removed, [handle(1)]);
    assert.equal(r.failed.length, 1);
    assert.equal(r.failed[0]?.name, handle(0));
    assert.match(r.failed[0]?.error ?? '', /disk says no/);
    assert.ok(fs.existsSync(path.join(rig.root, 'work', 'scratch', handle(0))));
    assert.equal(fs.existsSync(path.join(rig.root, 'work', 'scratch', handle(1))), false);
    const err = parsed(rig).find((l) => l['level'] === 'error');
    assert.ok(err);
    assert.equal(err['folder'], handle(0));
    assert.match(String(err['error']), /disk says no/);

    const retry = await rig.folders.sweep(() => undefined);
    assert.deepEqual(retry.removed, [handle(0)]);
  });

  it('reports a failing clone prune and still finishes the sweep', async () => {
    const rig = await rigAt();
    await rig.folders.prepareScratch(handle(0));
    await rig.clones.ensureClone(PROJECT);
    const gitDir = rig.clones.clonePath(PROJECT);
    fs.writeFileSync(path.join(gitDir, 'config'), 'this is [not valid');
    const r = await rig.folders.sweep(() => undefined);
    assert.deepEqual(r.removed, [handle(0)]);
    assert.ok(r.failed.some((f) => f.name === PROJECT));
    assert.ok(parsed(rig).some((l) => l['level'] === 'error' && l['project'] === PROJECT));
  });
});

describe('edited folders', () => {
  it('removes a worktree with local edits after retention and warns with the status', async () => {
    const rig = await rigAt();
    await rig.addMr(7, { 'a.txt': 'a' });
    const f = await rig.folders.prepareMrWorktree(handle(0), MR);
    fs.writeFileSync(path.join(f.path, 'a.txt'), 'edited');
    const r = await rig.folders.sweep(lookupOf({ [handle(0)]: { closedAt: daysAgo(8) } }));
    assert.deepEqual(r.removed, [handle(0)]);
    assert.equal(fs.existsSync(f.path), false);
    const warn = parsed(rig).find((l) => l['level'] === 'warn');
    assert.ok(warn);
    assert.equal(warn['folder'], handle(0));
    assert.match(String(warn['status']), /a\.txt/);
  });

  it('does not warn about a clean worktree', async () => {
    const rig = await rigAt();
    await rig.addMr(7, { 'a.txt': 'a' });
    await rig.folders.prepareMrWorktree(handle(0), MR);
    await rig.folders.sweep(lookupOf({ [handle(0)]: { closedAt: daysAgo(8) } }));
    assert.equal(parsed(rig).filter((l) => l['level'] === 'warn').length, 0);
  });
});

describe('ref cleanup', () => {
  it('drops the task ref of a worktree folder that is already gone', async () => {
    const rig = await rigAt();
    await rig.addMr(7, { 'a.txt': 'a' });
    const f = await rig.folders.prepareMrWorktree(handle(0), MR);
    fs.rmSync(f.path, { recursive: true });
    const r = await rig.folders.sweep(lookupOf({ [handle(0)]: { closedAt: null } }));
    assert.deepEqual(r, { removed: [], kept: [], failed: [] });
    assert.equal(await taskRef(rig, handle(0)), null);
    const list = await rig.clones.withClone(PROJECT, (c) => c.git(['worktree', 'list', '--porcelain']));
    assert.ok(!list.includes(handle(0)));
  });

  it('keeps the task ref while the folder is kept and leaves other refs alone', async () => {
    const rig = await rigAt();
    await rig.addMr(7, { 'a.txt': 'a' });
    await rig.folders.prepareMrWorktree(handle(0), MR);
    await rig.clones.withClone(PROJECT, (c) => c.git(['update-ref', 'refs/friday/bundles/x', rig.baseSha]));
    await rig.folders.sweep(lookupOf({ [handle(0)]: { closedAt: null } }));
    assert.notEqual(await taskRef(rig, handle(0)), null);
    const gitDir = rig.clones.clonePath(PROJECT);
    assert.equal((await runGit(['--git-dir', gitDir, 'rev-parse', 'refs/friday/bundles/x'])).trim(), rig.baseSha);
  });

  it('sweeps an engine with no clones and no folders', async () => {
    const rig = await rigAt();
    assert.deepEqual(await rig.folders.sweep(() => undefined), { removed: [], kept: [], failed: [] });
  });
});

describe('folders the clone no longer knows', () => {
  it('removes a worktree whose clone lost its record of it, in remove and in the sweep', async () => {
    const rig = await rigAt();
    await rig.addMr(7, { 'a.txt': 'a' });
    await rig.addMr(8, { 'b.txt': 'b' });
    await rig.folders.prepareMrWorktree(handle(0), MR);
    await rig.folders.prepareMrWorktree(handle(1), { project: PROJECT, iid: 8 });
    const gitDir = await rig.clones.withClone(PROJECT, (c) => Promise.resolve(c.gitDir));
    fs.rmSync(path.join(gitDir, 'worktrees'), { recursive: true, force: true });
    assert.equal(await rig.folders.remove(handle(0)), true);
    assert.equal(fs.existsSync(worktreePath(rig, handle(0))), false);
    const r = await rig.folders.sweep(lookupOf({ [handle(1)]: { closedAt: daysAgo(8) } }));
    assert.deepEqual(r, { removed: [handle(1)], kept: [], failed: [] });
    assert.equal(fs.existsSync(worktreePath(rig, handle(1))), false);
  });
});
