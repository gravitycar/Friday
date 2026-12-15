import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { bundleRef, MAX_PUSH_COMMITS, pruneBundleRefs } from '../src/handback/push-actions.js';
import { runGit } from '../src/workspace/git.js';
import { makeBundle } from './support/bundles.js';
import { DEFAULT_REF } from './support/gate.js';
import { makeHandbackRig, PUSH_TOKEN, type HandbackRig } from './support/handback-rig.js';
import { restoreRoot, tempRoot } from './support/temp-root.js';

afterEach(() => restoreRoot());

type Job = 'mr-comments' | 'rebases';

async function ask(
  r: HandbackRig,
  t: { handle: string; runId: number },
  req: Record<string, unknown>,
  origin: 'outbox' | 'agent' = 'outbox',
) {
  return r.gate.request({ task: t.handle, runId: t.runId, origin }, { ref: DEFAULT_REF, ...req });
}

function stage(r: HandbackRig, job: Job, file: string, lastSeen?: string) {
  const t = r.task(job);
  if (lastSeen !== undefined) r.store.tasks.setPrompt(t.handle, JSON.stringify({ last_seen_sha: lastSeen }));
  r.bundles.put(t.handle, t.runId, file);
  return t;
}

async function setup(opts: Parameters<typeof makeHandbackRig>[0] = {}) {
  tempRoot();
  return makeHandbackRig(opts);
}

async function fastForward(r: HandbackRig) {
  const tip = await r.work.commit({ 'feature.txt': 'two\n' });
  const { file } = await makeBundle(r.work, 'feat', 'master');
  return { tip, file };
}

async function rebased(r: HandbackRig) {
  await r.remote.commit({ 'master-change.txt': 'm\n' }, { branch: 'master' });
  await r.work.git(['fetch', '--quiet', 'origin']);
  await r.work.git(['rebase', '--quiet', 'origin/master']);
  const { file, tip } = await makeBundle(r.work, 'feat', 'master');
  return { file, tip };
}

async function bundleRefOf(r: HandbackRig, handle: string): Promise<string | null> {
  return r.clones.withClone('metarouter/ion', (c) => c.revParse(bundleRef(handle)));
}

function secretFree(r: HandbackRig): void {
  const walk = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = path.join(dir, e.name);
      return e.isDirectory() ? walk(full) : e.isSymbolicLink() ? [] : [full];
    });
  for (const file of walk(r.clones.root)) {
    assert.ok(!fs.readFileSync(file).includes(PUSH_TOKEN), `${file} holds the token`);
  }
  assert.ok(!r.lines.join('\n').includes(PUSH_TOKEN));
}

describe('push_branch', () => {
  it('pushes a fast-forward bundle and removes the bundle ref', async () => {
    const r = await setup();
    const { tip, file } = await fastForward(r);
    const t = stage(r, 'mr-comments', file);
    const out = await ask(r, t, { action: 'push_branch', branch: 'feat', commit: tip });
    assert.equal(out.result, 'done', String(out.reason));
    assert.equal((await r.rgit(['rev-parse', 'feat'])).trim(), tip);
    assert.equal(await bundleRefOf(r, t.handle), null);
    const row = r.store.actions.forTask(t.handle)[0];
    assert.ok(row?.detail?.startsWith('1 commit(s)'));
    assert.match(row?.detail ?? '', /agent change/);
    assert.equal(row?.scope, 'branch:feat');
  });

  it('records would in a dry run, leaves the remote alone and keeps the bundle ref', async () => {
    const r = await setup({ mode: 'dry-run' });
    const { tip, file } = await fastForward(r);
    const t = stage(r, 'mr-comments', file);
    const out = await ask(r, t, { action: 'push_branch', branch: 'feat', commit: tip });
    assert.equal(out.result, 'would');
    assert.equal((await r.rgit(['rev-parse', 'feat'])).trim(), r.head);
    assert.equal(await bundleRefOf(r, t.handle), tip);
    assert.match(r.store.actions.forTask(t.handle)[0]?.detail ?? '', /agent change/);
  });

  it('refuses in a dry run what a live run would refuse', async () => {
    const r = await setup({ mode: 'dry-run' });
    const { tip, file } = await fastForward(r);
    const t = stage(r, 'mr-comments', file);
    const out = await ask(r, t, { action: 'push_branch', branch: 'other', commit: tip });
    assert.equal(out.result, 'refused');
  });

  it('refuses a request from an agent', async () => {
    const r = await setup();
    const { tip, file } = await fastForward(r);
    const t = stage(r, 'mr-comments', file);
    const out = await ask(r, t, { action: 'push_branch', branch: 'feat', commit: tip }, 'agent');
    assert.equal(out.result, 'refused');
    assert.match(String(out.reason), /Bartleby handback/);
    assert.equal((await r.rgit(['rev-parse', 'feat'])).trim(), r.head);
  });

  it('refuses when no bundle was staged', async () => {
    const r = await setup();
    const t = r.task('mr-comments');
    const out = await ask(r, t, { action: 'push_branch', branch: 'feat', commit: r.head });
    assert.equal(out.result, 'refused');
    assert.match(String(out.reason), /no bundle/);
  });

  it('refuses a bundle staged for a different run of the task', async () => {
    const r = await setup();
    const { tip, file } = await fastForward(r);
    const t = r.task('mr-comments');
    r.bundles.put(t.handle, t.runId + 1, file);
    const out = await ask(r, t, { action: 'push_branch', branch: 'feat', commit: tip });
    assert.equal(out.result, 'refused');
    assert.match(String(out.reason), /no bundle/);
  });

  it('refuses a rewrite of the branch', async () => {
    const r = await setup();
    const { file, tip } = await rebased(r);
    const t = stage(r, 'mr-comments', file);
    const out = await ask(r, t, { action: 'push_branch', branch: 'feat', commit: tip });
    assert.equal(out.result, 'refused');
    assert.match(String(out.reason), /only adds commits/);
    assert.equal((await r.rgit(['rev-parse', 'feat'])).trim(), r.head);
  });

  it('refuses a branch other than the MR source branch', async () => {
    const r = await setup();
    const { tip, file } = await fastForward(r);
    const t = stage(r, 'mr-comments', file);
    const out = await ask(r, t, { action: 'push_branch', branch: 'other', commit: tip });
    assert.equal(out.result, 'refused');
    assert.match(String(out.reason), /not this MR's source branch feat/);
  });

  it('refuses a request whose MR is not open', async () => {
    const r = await setup({ mr: { state: 'merged' } });
    const { tip, file } = await fastForward(r);
    const t = stage(r, 'mr-comments', file);
    const out = await ask(r, t, { action: 'push_branch', branch: 'feat', commit: tip });
    assert.match(String(out.reason), /not open/);
  });

  it('refuses a fork merge request', async () => {
    const r = await setup({ mr: { source_project_id: 2 } });
    const { tip, file } = await fastForward(r);
    const t = stage(r, 'mr-comments', file);
    const out = await ask(r, t, { action: 'push_branch', branch: 'feat', commit: tip });
    assert.equal(out.result, 'refused');
    assert.match(String(out.reason), /fork/);
  });

  const unsafe: [string, string][] = [
    ['a leading dash', '-feat'],
    ['two dots', 'a..b'],
    ['a reflog selector', 'a@{1}'],
    ['a trailing slash', 'feat/'],
    ['a lock suffix', 'feat.lock'],
    ['a space', 'a b'],
    ['a shell character', 'a;b'],
    ['an empty name', ''],
    ['a double slash', 'a//b'],
  ];
  for (const [name, branch] of unsafe) {
    it(`refuses a branch with ${name} before any git runs`, async () => {
      const r = await setup();
      const t = r.task('mr-comments');
      const out = await ask(r, t, { action: 'push_branch', branch, commit: r.head });
      assert.equal(out.result, 'refused');
      assert.deepEqual(r.clones.projects(), []);
    });
  }

  for (const job of ['mr-comments', 'rebases'] as const) {
    for (const protectedName of ['master', 'main', 'develop']) {
      it(`never pushes to ${protectedName} for a ${job} task`, async () => {
        const r = await setup({ mr: { source_branch: protectedName, target_branch: 'release' } });
        const { tip, file } = await fastForward(r);
        const t = stage(r, job, file, r.head);
        const out = await ask(r, t, {
          action: job === 'rebases' ? 'force_push_branch' : 'push_branch',
          branch: protectedName,
          commit: tip,
        });
        assert.equal(out.result, 'refused');
        assert.match(String(out.reason), new RegExp(`never pushes to ${protectedName}`));
        assert.deepEqual(r.clones.projects(), []);
      });
    }
  }

  it('never pushes to the MR target branch even when it has another name', async () => {
    const r = await setup({ mr: { source_branch: 'release-1', target_branch: 'release-1' } });
    const { tip, file } = await fastForward(r);
    const t = stage(r, 'mr-comments', file);
    const out = await ask(r, t, { action: 'push_branch', branch: 'release-1', commit: tip });
    assert.equal(out.result, 'refused');
    assert.match(String(out.reason), /never pushes to release-1/);
  });

  it('refuses a bundle holding an extra ref', async () => {
    const r = await setup();
    const tip = await r.work.commit({ 'feature.txt': 'two\n' });
    await r.work.git(['branch', 'extra']);
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-b-')), 'x.bundle');
    await r.work.git(['bundle', 'create', file, 'feat', 'extra', '--not', 'origin/master', 'origin/feat']);
    const t = stage(r, 'mr-comments', file);
    const out = await ask(r, t, { action: 'push_branch', branch: 'feat', commit: tip });
    assert.equal(out.result, 'refused');
    assert.match(String(out.reason), /must hold only refs\/heads\/feat/);
  });

  it('refuses a bundle whose ref is not the task branch', async () => {
    const r = await setup();
    const tip = await r.work.commit({ 'feature.txt': 'two\n' });
    await r.work.git(['branch', 'master-copy']);
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-b-')), 'x.bundle');
    await r.work.git(['bundle', 'create', file, 'master-copy', '--not', 'origin/feat']);
    const t = stage(r, 'mr-comments', file);
    const out = await ask(r, t, { action: 'push_branch', branch: 'feat', commit: tip });
    assert.equal(out.result, 'refused');
    assert.match(String(out.reason), /must hold only refs\/heads\/feat/);
    assert.deepEqual(r.clones.projects(), []);
  });

  it('refuses a commit that is not the bundle tip', async () => {
    const r = await setup();
    const { file } = await fastForward(r);
    const t = stage(r, 'mr-comments', file);
    const out = await ask(r, t, { action: 'push_branch', branch: 'feat', commit: 'c'.repeat(40) });
    assert.equal(out.result, 'refused');
    assert.match(String(out.reason), /must hold only/);
  });

  it('refuses a bundle that is not a git bundle before any git runs', async () => {
    const r = await setup();
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-b-')), 'x.bundle');
    fs.writeFileSync(file, 'not a bundle at all\n');
    const t = stage(r, 'mr-comments', file);
    const out = await ask(r, t, { action: 'push_branch', branch: 'feat', commit: r.head });
    assert.equal(out.result, 'refused');
    assert.match(String(out.reason), /not a valid git bundle/);
    assert.deepEqual(r.clones.projects(), []);
  });

  it('refuses when the branch moved after the MR was read', async () => {
    const r = await setup();
    const { tip, file } = await fastForward(r);
    await r.remote.commit({ 'other.txt': 'x\n' }, { branch: 'feat' });
    await r.rgit(['checkout', '--quiet', 'master']);
    const t = stage(r, 'mr-comments', file);
    const out = await ask(r, t, { action: 'push_branch', branch: 'feat', commit: tip });
    assert.equal(out.result, 'refused');
    assert.match(String(out.reason), /moved/);
    assert.notEqual((await r.rgit(['rev-parse', 'feat'])).trim(), tip);
  });

  it('refuses a bundle whose prerequisites are missing from GitLab', async () => {
    const r = await setup();
    const middle = await r.work.commit({ 'a.txt': 'a\n' });
    const tip = await r.work.commit({ 'b.txt': 'b\n' });
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-b-')), 'x.bundle');
    await r.work.git(['bundle', 'create', file, 'feat', '--not', middle]);
    const t = stage(r, 'mr-comments', file);
    const out = await ask(r, t, { action: 'push_branch', branch: 'feat', commit: tip });
    assert.equal(out.result, 'refused');
    assert.match(String(out.reason), /could not be read/);
    assert.equal((await r.rgit(['rev-parse', 'feat'])).trim(), r.head);
  });

  it('refuses a bundle that adds no commits', async () => {
    const r = await setup();
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-b-')), 'x.bundle');
    await r.work.git(['bundle', 'create', file, 'feat']);
    const t = stage(r, 'mr-comments', file);
    const out = await ask(r, t, { action: 'push_branch', branch: 'feat', commit: r.head });
    assert.equal(out.result, 'refused');
    assert.match(String(out.reason), /adds no commits/);
  });

  it('refuses a push of more commits than the limit', async () => {
    const r = await setup();
    let tip = r.head;
    for (let i = 0; i <= MAX_PUSH_COMMITS; i++) tip = await r.work.commit({ 'many.txt': `${i}\n` });
    const { file } = await makeBundle(r.work, 'feat', 'master');
    const t = stage(r, 'mr-comments', file);
    const out = await ask(r, t, { action: 'push_branch', branch: 'feat', commit: tip });
    assert.equal(out.result, 'refused');
    assert.match(String(out.reason), /pushes 1 to 100/);
  });

  it('records the push when a commit subject is enormous', async () => {
    const r = await setup();
    fs.writeFileSync(path.join(r.work.dir, 'big.txt'), 'x\n');
    const msgFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-msg-')), 'msg');
    fs.writeFileSync(msgFile, `${'s'.repeat(150_000)}\n`);
    await r.work.git(['add', '--all']);
    await r.work.git(['commit', '--quiet', '-F', msgFile]);
    const tip = (await r.work.git(['rev-parse', 'HEAD'])).trim();
    const { file } = await makeBundle(r.work, 'feat', 'master');
    const t = stage(r, 'mr-comments', file);
    const out = await ask(r, t, { action: 'push_branch', branch: 'feat', commit: tip });
    assert.equal(out.result, 'done', String(out.reason));
    const rows = r.store.actions.forTask(t.handle);
    assert.equal(rows.length, 1);
    assert.ok((rows[0]?.detail ?? '').length < 20_500);
  });

  it('refuses force_push_branch for a task that is not a rebase task', async () => {
    const r = await setup();
    const { file, tip } = await rebased(r);
    const t = stage(r, 'mr-comments', file, r.head);
    const out = await ask(r, t, { action: 'force_push_branch', branch: 'feat', commit: tip });
    assert.equal(out.result, 'refused');
    assert.match(String(out.reason), /not an action of the mr-comments job/);
    assert.equal((await r.rgit(['rev-parse', 'feat'])).trim(), r.head);
  });

  it('leaves no bundle ref behind when a push is refused after the bundle was fetched', async () => {
    const r = await setup();
    const { file, tip } = await rebased(r);
    const t = stage(r, 'mr-comments', file);
    const out = await ask(r, t, { action: 'push_branch', branch: 'feat', commit: tip });
    assert.equal(out.result, 'refused');
    assert.equal(await bundleRefOf(r, t.handle), null);
    assert.equal((await r.rgit(['rev-parse', 'feat'])).trim(), r.head);
  });

  it('keeps the token out of the clone, the log and the action rows', async () => {
    const r = await setup();
    const { tip, file } = await fastForward(r);
    const t = stage(r, 'mr-comments', file);
    const out = await ask(r, t, { action: 'push_branch', branch: 'feat', commit: tip });
    assert.equal(out.result, 'done', String(out.reason));
    secretFree(r);
    assert.ok(!JSON.stringify(r.store.actions.forTask(t.handle)).includes(PUSH_TOKEN));
  });

  it('never runs a pre-push hook planted in the work clone', async () => {
    const r = await setup();
    const { tip, file } = await fastForward(r);
    const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-hook-')), 'ran');
    const hook = `#!/bin/sh\ntouch '${marker}'\nexit 0\n`;
    const gitDir = await r.clones.ensureClone('metarouter/ion');
    fs.mkdirSync(path.join(gitDir, 'hooks'), { recursive: true });
    for (const dir of [path.join(gitDir, 'hooks'), path.join(os.tmpdir(), 'friday-hookspath')]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'pre-push'), hook, { mode: 0o755 });
    }
    await runGit(['-C', gitDir, 'config', 'core.hooksPath', path.join(os.tmpdir(), 'friday-hookspath')]);
    const t = stage(r, 'mr-comments', file);
    const out = await ask(r, t, { action: 'push_branch', branch: 'feat', commit: tip });
    assert.equal(out.result, 'done', String(out.reason));
    assert.equal(fs.existsSync(marker), false);
    assert.equal((await r.rgit(['rev-parse', 'feat'])).trim(), tip);
  });

  it('never runs a hook that arrives inside the pushed commits', async () => {
    const r = await setup();
    const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-hook-')), 'ran');
    const tip = await r.work.commit({
      '.githooks/pre-push': `#!/bin/sh\ntouch '${marker}'\n`,
      '.githooks/post-checkout': `#!/bin/sh\ntouch '${marker}'\n`,
    });
    fs.chmodSync(path.join(r.work.dir, '.githooks/pre-push'), 0o755);
    const { file } = await makeBundle(r.work, 'feat', 'master');
    const t = stage(r, 'mr-comments', file);
    const out = await ask(r, t, { action: 'push_branch', branch: 'feat', commit: tip });
    assert.equal(out.result, 'done', String(out.reason));
    assert.equal(fs.existsSync(marker), false);
  });
});

describe('force_push_branch', () => {
  it('force-pushes a rebased branch when the lease holds', async () => {
    const r = await setup();
    const { file, tip } = await rebased(r);
    const t = stage(r, 'rebases', file, r.head);
    const out = await ask(r, t, { action: 'force_push_branch', branch: 'feat', commit: tip });
    assert.equal(out.result, 'done', String(out.reason));
    assert.equal((await r.rgit(['rev-parse', 'feat'])).trim(), tip);
    assert.equal(await bundleRefOf(r, t.handle), null);
  });

  it('records would in a dry run without touching the remote', async () => {
    const r = await setup({ mode: 'dry-run' });
    const { file, tip } = await rebased(r);
    const t = stage(r, 'rebases', file, r.head);
    const out = await ask(r, t, { action: 'force_push_branch', branch: 'feat', commit: tip });
    assert.equal(out.result, 'would');
    assert.equal((await r.rgit(['rev-parse', 'feat'])).trim(), r.head);
  });

  it('refuses when the task has no last-seen commit', async () => {
    const r = await setup();
    const { file, tip } = await rebased(r);
    const t = stage(r, 'rebases', file);
    const out = await ask(r, t, { action: 'force_push_branch', branch: 'feat', commit: tip });
    assert.equal(out.result, 'refused');
    assert.match(String(out.reason), /no last-seen commit/);
  });

  it('refuses when the last-seen commit is stale', async () => {
    const r = await setup();
    const { file, tip } = await rebased(r);
    const t = stage(r, 'rebases', file, 'b'.repeat(40));
    const out = await ask(r, t, { action: 'force_push_branch', branch: 'feat', commit: tip });
    assert.equal(out.result, 'refused');
    assert.match(String(out.reason), /moved since Friday last saw it/);
    assert.equal((await r.rgit(['rev-parse', 'feat'])).trim(), r.head);
  });

  it('refuses a bundle that shares no history with the target branch', async () => {
    const r = await setup();
    await r.work.git(['checkout', '--quiet', '--orphan', 'island']);
    await r.work.git(['rm', '-rf', '--quiet', '.']);
    const tip = await r.work.commit({ 'island.txt': 'x\n' });
    await r.work.git(['branch', '--force', 'feat', 'HEAD']);
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-b-')), 'x.bundle');
    await r.work.git(['bundle', 'create', file, 'feat']);
    const t = stage(r, 'rebases', file, r.head);
    const out = await ask(r, t, { action: 'force_push_branch', branch: 'feat', commit: tip });
    assert.equal(out.result, 'refused');
    assert.match(String(out.reason), /shares no history/);
    assert.equal((await r.rgit(['rev-parse', 'feat'])).trim(), r.head);
  });

  it('refuses when the lease is lost between the check and the push', async () => {
    const r = await setup({
      wrapHandlers: (h, rig) => ({
        ...h,
        force_push_branch: {
          ...h.force_push_branch,
          prepare: async (req, env) => {
            const prepared = await h.force_push_branch.prepare(req, env);
            await rig.remote.commit({ 'late.txt': 'x\n' }, { branch: 'feat' });
            await rig.rgit(['checkout', '--quiet', 'master']);
            return prepared;
          },
        },
      }),
    });
    const { file, tip } = await rebased(r);
    const t = stage(r, 'rebases', file, r.head);
    const out = await ask(r, t, { action: 'force_push_branch', branch: 'feat', commit: tip });
    assert.equal(out.result, 'refused');
    assert.match(String(out.reason), /GitLab error: push rejected/);
    assert.notEqual((await r.rgit(['rev-parse', 'feat'])).trim(), tip);
  });

  it('leaves no bundle ref behind when the push fails', async () => {
    const r = await setup({
      wrapHandlers: (h, rig) => ({
        ...h,
        force_push_branch: {
          ...h.force_push_branch,
          prepare: async (req, env) => {
            const prepared = await h.force_push_branch.prepare(req, env);
            await rig.remote.commit({ 'late.txt': 'x\n' }, { branch: 'feat' });
            await rig.rgit(['checkout', '--quiet', 'master']);
            return prepared;
          },
        },
      }),
    });
    const { file, tip } = await rebased(r);
    const t = stage(r, 'rebases', file, r.head);
    const out = await ask(r, t, { action: 'force_push_branch', branch: 'feat', commit: tip });
    assert.equal(out.result, 'refused');
    assert.equal(await bundleRefOf(r, t.handle), null);
  });
});

describe('push_branch ref cleanup', () => {
  it('leaves the action done when the bundle ref cannot be deleted after the push', async () => {
    let clones: HandbackRig['clones'] | null = null;
    const r = await setup({
      wrapHandlers: (h) => ({
        ...h,
        push_branch: {
          ...h.push_branch,
          prepare: async (req, env) => {
            const prepared = await h.push_branch.prepare(req, env);
            await clones?.withClone('metarouter/ion', async (c) => {
              const gitDir = (await c.git(['rev-parse', '--absolute-git-dir'])).trim();
              fs.writeFileSync(path.join(gitDir, bundleRef(env.ctx.task) + '.lock'), '');
            });
            return prepared;
          },
        },
      }),
    });
    clones = r.clones;
    const { tip, file } = await fastForward(r);
    const t = stage(r, 'mr-comments', file);
    const out = await ask(r, t, { action: 'push_branch', branch: 'feat', commit: tip });
    assert.equal(out.result, 'done', String(out.reason));
    assert.equal((await r.rgit(['rev-parse', 'feat'])).trim(), tip);
    const rows = r.store.actions.forTask(t.handle);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.result, 'done');
  });
});

describe('pruneBundleRefs', () => {
  it('removes bundle refs of long-closed and unknown tasks and keeps the rest', async () => {
    const r = await setup({ mode: 'dry-run' });
    const now = new Date('2026-12-14T00:00:00.000Z');
    const handles: string[] = [];
    for (let i = 0; i < 4; i++) {
      const tip = await r.work.commit({ 'feature.txt': `v${i}\n` });
      const { file } = await makeBundle(r.work, 'feat', 'master');
      const t = r.task('mr-comments', `metarouter/ion!${5000 + i}`);
      r.bundles.put(t.handle, t.runId, file);
      r.store.tasks.setPrompt(t.handle, '{}');
      await r.clones.withClone('metarouter/ion', async (c) => {
        await c.git(['fetch', '--no-tags', '--no-write-fetch-head', file, `+refs/heads/feat:${bundleRef(t.handle)}`], {
          config: { 'protocol.file.allow': 'always' },
        });
      });
      assert.ok(tip);
      handles.push(t.handle);
    }
    const [old, recent, open, unknown] = handles as [string, string, string, string];
    const closedAt: Record<string, string | null> = {
      [old]: '2026-12-05T00:00:00.000Z',
      [recent]: '2026-12-12T00:00:00.000Z',
      [open]: null,
    };
    const deleted = await pruneBundleRefs(
      r.clones,
      (handle) => (handle === unknown || !(handle in closedAt) ? undefined : { closedAt: closedAt[handle] ?? null }),
      now,
    );
    assert.deepEqual(deleted.sort(), [bundleRef(old), bundleRef(unknown)].sort());
    assert.equal(await bundleRefOf(r, old), null);
    assert.equal(await bundleRefOf(r, unknown), null);
    assert.ok(await bundleRefOf(r, recent));
    assert.ok(await bundleRefOf(r, open));
  });

  it('does nothing when there are no clones', async () => {
    const r = await setup();
    assert.deepEqual(await pruneBundleRefs(r.clones, () => undefined, new Date()), []);
  });
});
