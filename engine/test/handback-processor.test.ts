import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { JobMode } from '../src/api/contract.js';
import type { HandbackContext } from '../src/bartleby/handback.js';
import { BUNDLE_MAX_BYTES, OUTBOX_MAX_BYTES, type HandbackFiles } from '../src/bartleby/protocol.js';
import type { JobFile } from '../src/jobs/job-file.js';
import { createHandbackProcessor, type FinishHooks } from '../src/handback/processor.js';
import { bundleRef } from '../src/handback/push-actions.js';
import { FakeBartlebyRemote } from './support/fake-bartleby.js';
import { makeBundle } from './support/bundles.js';
import { DEFAULT_REF } from './support/gate.js';
import { makeHandbackRig, type HandbackRig } from './support/handback-rig.js';
import { restoreRoot, tempRoot } from './support/temp-root.js';

afterEach(() => restoreRoot());

const OTHER_MR = 'metarouter/roost!12';

interface Setup {
  r: HandbackRig;
  root: string;
  remote: FakeBartlebyRemote;
  run(
    t: { handle: string; runId: number },
    over?: {
      outbox?: string;
      bundle?: Buffer | string | null;
      files?: Partial<HandbackFiles>;
      mode?: JobMode;
      hooks?: FinishHooks;
    },
  ): Promise<{ reported: boolean }>;
}

async function setup(opts: Parameters<typeof makeHandbackRig>[0] = {}): Promise<Setup> {
  tempRoot();
  const r = await makeHandbackRig(opts);
  const root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-hb-')), 'handback');
  const remote = new FakeBartlebyRemote();
  return {
    r,
    root,
    remote,
    run(t, over = {}) {
      const outbox = over.outbox === undefined ? null : Buffer.from(over.outbox);
      const bundle = over.bundle === undefined || over.bundle === null ? null : Buffer.from(over.bundle);
      remote.opts.outbox = outbox ?? undefined;
      remote.opts.bundle = bundle ?? undefined;
      const files: HandbackFiles = {
        outbox: outbox === null ? null : { kind: 'file', size: outbox.length },
        bundle: bundle === null ? null : { kind: 'file', size: bundle.length },
        ...over.files,
      };
      const processor = createHandbackProcessor({
        store: r.store,
        gate: r.gate,
        bundles: r.bundles,
        root,
        ...(over.hooks === undefined ? {} : { hooks: over.hooks }),
      });
      const ctx: HandbackContext = {
        task: r.store.tasks.get(t.handle),
        job: { settings: { mode: over.mode ?? 'live' } } as unknown as JobFile,
        runId: t.runId,
        runKey: `run-${t.runId}`,
        folder: '/srv/quickwin/work/x',
        cloneHead: null,
        files,
        remote,
        log: r.log,
      };
      return processor.process(ctx);
    },
  };
}

function json(actions: unknown[], finish?: unknown): string {
  return JSON.stringify({ version: 1, actions, ...(finish === undefined ? {} : { finish }) });
}

async function pushable(s: Setup) {
  const tip = await s.r.work.commit({ 'feature.txt': 'two\n' });
  const { file } = await makeBundle(s.r.work, 'feat', 'master');
  const push = { action: 'push_branch', branch: 'feat', commit: tip };
  return { tip, push, bundle: fs.readFileSync(file) };
}

const DONE = { status: 'done-auto', notes: 'fixed' };

function status(s: Setup, handle: string): string {
  return s.r.store.tasks.get(handle).status;
}

function notes(s: Setup, handle: string): string {
  return s.r.store.tasks.get(handle).notes;
}

function actionNames(s: Setup, handle: string): string[] {
  return s.r.store.actions.forTask(handle).map((a) => a.action);
}

describe('handback processor', () => {
  it('pushes the bundle and closes the task done-auto', async () => {
    const s = await setup();
    const { tip, push, bundle } = await pushable(s);
    const t = s.r.task('mr-comments');
    const out = await s.run(t, { outbox: json([push], DONE), bundle });
    assert.deepEqual(out, { reported: true });
    assert.equal(status(s, t.handle), 'done-auto');
    assert.equal((await s.r.rgit(['rev-parse', 'feat'])).trim(), tip);
    assert.deepEqual(s.remote.reads, ['outbox', 'bundle']);
  });

  it('removes its handback folder and the staged bundle afterwards', async () => {
    const s = await setup();
    const { push, bundle } = await pushable(s);
    const t = s.r.task('mr-comments');
    await s.run(t, { outbox: json([push], DONE), bundle });
    assert.deepEqual(fs.readdirSync(s.root), []);
    assert.equal(s.r.bundles.get(t.handle, t.runId), null);
  });

  it('cleans up even when the outbox is refused', async () => {
    const s = await setup();
    const t = s.r.task('mr-comments');
    await s.run(t, { outbox: '{' });
    assert.deepEqual(fs.readdirSync(s.root), []);
  });

  describe('a hostile outbox', () => {
    const hostile: [string, string][] = [
      ['bad JSON', '{"version": 1, "actions": ['],
      ['an extra top-level key', '{"version":1,"actions":[],"token":"x"}'],
      ['a wrong version', '{"version":9,"actions":[]}'],
      ['two pushes', json([{ action: 'push_branch' }, { action: 'force_push_branch' }])],
      ['a bad finish status', json([], { status: 'merged', notes: '' })],
      ['too many requests', json(Array.from({ length: 51 }, () => ({ action: 'post_mr_comment', body: 'x' })))],
      ['an oversize body', ' '.repeat(OUTBOX_MAX_BYTES + 1)],
    ];
    for (const [name, outbox] of hostile) {
      it(`refuses ${name}, escalates and sends nothing`, async () => {
        const s = await setup();
        const t = s.r.task('mr-comments');
        const out = await s.run(t, { outbox });
        assert.deepEqual(out, { reported: true });
        assert.equal(status(s, t.handle), 'needs feedback');
        assert.match(notes(s, t.handle), /refused the run's outbox/);
        assert.deepEqual(actionNames(s, t.handle), []);
        assert.equal(s.r.fake.writes().length, 0);
        assert.equal(s.r.clones.projects().length, 0);
      });
    }

    it('refuses an outbox that is a symlink without reading it', async () => {
      const s = await setup();
      const t = s.r.task('mr-comments');
      const out = await s.run(t, { outbox: json([]), files: { outbox: { kind: 'symlink', size: 5 } } });
      assert.deepEqual(out, { reported: true });
      assert.equal(status(s, t.handle), 'needs feedback');
      assert.match(notes(s, t.handle), /symlink/);
      assert.deepEqual(s.remote.reads, []);
    });

    it('refuses an outbox that is not a regular file', async () => {
      const s = await setup();
      const t = s.r.task('mr-comments');
      await s.run(t, { outbox: json([]), files: { outbox: { kind: 'other', size: 5 } } });
      assert.equal(status(s, t.handle), 'needs feedback');
      assert.deepEqual(s.remote.reads, []);
    });

    it('refuses an outbox that reports a size over the limit without reading it', async () => {
      const s = await setup();
      const t = s.r.task('mr-comments');
      await s.run(t, { outbox: json([]), files: { outbox: { kind: 'file', size: OUTBOX_MAX_BYTES + 1 } } });
      assert.equal(status(s, t.handle), 'needs feedback');
      assert.deepEqual(s.remote.reads, []);
    });

    it('refuses a request on another merge request', async () => {
      const s = await setup();
      const t = s.r.task('mr-comments');
      const out = await s.run(t, {
        outbox: json([{ action: 'reply_to_thread', ref: OTHER_MR, thread: 'd1', body: 'x' }], DONE),
      });
      assert.deepEqual(out, { reported: true });
      assert.equal(status(s, t.handle), 'needs feedback');
      assert.match(notes(s, t.handle), /Request 1 \(reply_to_thread\)/);
      assert.equal(s.r.fake.writes().length, 0);
    });

    it('refuses a push whose branch is not the task branch', async () => {
      const s = await setup();
      const { tip, bundle } = await pushable(s);
      const t = s.r.task('mr-comments');
      const out = await s.run(t, {
        outbox: json([{ action: 'push_branch', branch: 'master', commit: tip }], DONE),
        bundle,
      });
      assert.deepEqual(out, { reported: true });
      assert.equal(status(s, t.handle), 'needs feedback');
      assert.match(notes(s, t.handle), /source branch feat|never pushes to master/);
      assert.equal((await s.r.rgit(['rev-parse', 'master'])).trim().length, 40);
      assert.notEqual((await s.r.rgit(['rev-parse', 'feat'])).trim(), tip);
    });

    it('refuses a push to the target branch with a bundle holding that branch', async () => {
      const s = await setup({ mr: { source_branch: 'master', target_branch: 'release' } });
      const { tip, bundle } = await pushable(s);
      const t = s.r.task('mr-comments');
      await s.run(t, { outbox: json([{ action: 'push_branch', branch: 'master', commit: tip }], DONE), bundle });
      assert.equal(status(s, t.handle), 'needs feedback');
      assert.match(notes(s, t.handle), /never pushes to master/);
    });

    it('refuses an action that is not on the job list', async () => {
      const s = await setup();
      const t = s.r.task('mr-comments');
      await s.run(t, { outbox: json([{ action: 'post_mr_comment', body: 'x' }], DONE) });
      assert.equal(status(s, t.handle), 'needs feedback');
      assert.match(notes(s, t.handle), /Request 1 \(post_mr_comment\)/);
      assert.equal(s.r.fake.writes().length, 0);
    });

    it('keeps the escalation note within the limit when the run wrote huge notes', async () => {
      const s = await setup();
      const t = s.r.task('mr-comments');
      const out = await s.run(t, {
        outbox: json([{ action: 'approve_mr' }], { status: 'done-auto', notes: 'n'.repeat(31_900) }),
      });
      assert.deepEqual(out, { reported: true });
      assert.equal(status(s, t.handle), 'needs feedback');
      const note = notes(s, t.handle);
      assert.match(note, /"approve_mr" is not an outward action/);
      assert.ok(Array.from(note).length <= 32_000);
      assert.match(note, /\[notes cut\]/);
    });

    it('closes with a capped note when a done-auto finish has maximum-length notes', async () => {
      const s = await setup();
      const t = s.r.task('mr-comments');
      await s.run(t, { outbox: json([], { status: 'done-auto', notes: 'n'.repeat(32_000) }) });
      assert.equal(status(s, t.handle), 'done-auto');
    });

    it('caps a very long refused-request list and still escalates within the limit', async () => {
      const s = await setup();
      const t = s.r.task('mr-comments');
      const actions = Array.from({ length: 50 }, (_, i) => ({ action: `bogus_${i}_${'x'.repeat(400)}` }));
      const out = await s.run(t, { outbox: json(actions, { status: 'done-auto', notes: 'short own notes' }) });
      assert.deepEqual(out, { reported: true });
      assert.equal(status(s, t.handle), 'needs feedback');
      const note = notes(s, t.handle);
      assert.match(note, /^Friday refused part of the run's outbox:/);
      assert.match(note, /is not an outward action/);
      assert.match(note, /\[notes cut\]/);
      assert.ok(Array.from(note).length <= 32_000);
    });

    it('closes done-auto without throwing when the finish note is only whitespace', async () => {
      const s = await setup();
      const t = s.r.task('mr-comments');
      const out = await s.run(t, { outbox: json([], { status: 'done-auto', notes: '   \n\t  ' }) });
      assert.deepEqual(out, { reported: true });
      assert.equal(status(s, t.handle), 'done-auto');
    });

    it('does not repeat whitespace-only run notes in a refusal escalation', async () => {
      const s = await setup();
      const t = s.r.task('mr-comments');
      await s.run(t, { outbox: json([{ action: 'approve_mr' }], { status: 'done-auto', notes: '  \n ' }) });
      assert.equal(status(s, t.handle), 'needs feedback');
      assert.doesNotMatch(notes(s, t.handle), /own notes/);
    });

    it('refuses an unknown action name and records no row', async () => {
      const s = await setup();
      const t = s.r.task('mr-comments');
      await s.run(t, { outbox: json([{ action: 'approve_mr' }], DONE) });
      assert.equal(status(s, t.handle), 'needs feedback');
      assert.match(notes(s, t.handle), /"approve_mr" is not an outward action/);
      assert.deepEqual(actionNames(s, t.handle), []);
    });

    it('refuses any request from an ad-hoc task for a story reference', async () => {
      const s = await setup();
      const t = s.r.task('ad-hoc', 'adhoc-1');
      await s.run(t, { outbox: json([{ action: 'post_mr_comment', body: 'x' }], DONE) });
      assert.equal(status(s, t.handle), 'needs feedback');
      assert.equal(s.r.fake.writes().length, 0);
    });
  });

  describe('a hostile bundle', () => {
    it('refuses a bundle over the size limit before reading it', async () => {
      const s = await setup();
      const { push } = await pushable(s);
      const t = s.r.task('mr-comments');
      const out = await s.run(t, {
        outbox: json([push], DONE),
        bundle: 'x',
        files: { bundle: { kind: 'file', size: BUNDLE_MAX_BYTES + 1 } },
      });
      assert.deepEqual(out, { reported: true });
      assert.equal(status(s, t.handle), 'needs feedback');
      assert.match(notes(s, t.handle), /no bundle/);
      assert.deepEqual(s.remote.reads, ['outbox']);
      assert.equal(s.r.clones.projects().length, 0);
    });

    it('refuses a bundle that is a symlink', async () => {
      const s = await setup();
      const { push, bundle } = await pushable(s);
      const t = s.r.task('mr-comments');
      await s.run(t, {
        outbox: json([push], DONE),
        bundle,
        files: { bundle: { kind: 'symlink', size: bundle.length } },
      });
      assert.equal(status(s, t.handle), 'needs feedback');
      assert.match(notes(s, t.handle), /symlink, not a regular file, so it was not used/);
      assert.deepEqual(s.remote.reads, ['outbox']);
    });

    it('refuses a malformed bundle before any git runs', async () => {
      const s = await setup();
      const { push } = await pushable(s);
      const t = s.r.task('mr-comments');
      await s.run(t, { outbox: json([push], DONE), bundle: Buffer.from('definitely not a bundle') });
      assert.equal(status(s, t.handle), 'needs feedback');
      assert.match(notes(s, t.handle), /not a valid git bundle/);
      assert.equal(s.r.clones.projects().length, 0);
    });

    it('refuses a bundle whose ref is not the task branch', async () => {
      const s = await setup();
      const tip = await s.r.work.commit({ 'feature.txt': 'two\n' });
      await s.r.work.git(['branch', 'sneaky']);
      const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-b-')), 'x.bundle');
      await s.r.work.git(['bundle', 'create', file, 'sneaky', '--not', 'origin/feat']);
      const t = s.r.task('mr-comments');
      await s.run(t, {
        outbox: json([{ action: 'push_branch', branch: 'feat', commit: tip }], DONE),
        bundle: fs.readFileSync(file),
      });
      assert.equal(status(s, t.handle), 'needs feedback');
      assert.match(notes(s, t.handle), /must hold only refs\/heads\/feat/);
      assert.notEqual((await s.r.rgit(['rev-parse', 'feat'])).trim(), tip);
    });
  });

  it('sends the push before the other requests', async () => {
    const s = await setup();
    const { push, bundle } = await pushable(s);
    const t = s.r.task('mr-comments');
    await s.run(t, {
      outbox: json([{ action: 'reply_to_thread', thread: 'd1', body: 'Fixed' }, push], DONE),
      bundle,
    });
    assert.deepEqual(actionNames(s, t.handle), ['push_branch', 'reply_to_thread']);
    assert.equal(status(s, t.handle), 'done-auto');
  });

  it('sends no other request when the push fails and says so', async () => {
    const s = await setup();
    const { push } = await pushable(s);
    const t = s.r.task('mr-comments');
    await s.run(t, {
      outbox: json([{ action: 'reply_to_thread', thread: 'd1', body: 'Fixed' }, push], DONE),
      bundle: Buffer.from('junk'),
    });
    assert.equal(status(s, t.handle), 'needs feedback');
    assert.match(notes(s, t.handle), /did not send the other 1 request because the push failed/);
    assert.equal(s.r.fake.writes().length, 0);
    assert.deepEqual(actionNames(s, t.handle), ['push_branch']);
  });

  it('escalates a rejected push and leaves no bundle ref behind', async () => {
    const s = await setup({
      wrapHandlers: (h, rig) => ({
        ...h,
        push_branch: {
          ...h.push_branch,
          prepare: async (req, env) => {
            const prepared = await h.push_branch.prepare(req, env);
            await rig.remote.commit({ 'late.txt': 'x\n' }, { branch: 'feat' });
            await rig.rgit(['checkout', '--quiet', 'master']);
            return prepared;
          },
        },
      }),
    });
    const { push, bundle } = await pushable(s);
    const t = s.r.task('mr-comments');
    await s.run(t, { outbox: json([push], DONE), bundle });
    assert.equal(status(s, t.handle), 'needs feedback');
    assert.match(notes(s, t.handle), /GitLab error: push rejected/);
    assert.equal(await s.r.clones.withClone('metarouter/ion', (c) => c.revParse(bundleRef(t.handle))), null);
  });

  it('sends a request without a ref against the task ref', async () => {
    const s = await setup();
    const t = s.r.task('mr-comments');
    await s.run(t, { outbox: json([{ action: 'reply_to_thread', thread: 'd1', body: 'Fixed' }], DONE) });
    assert.equal(status(s, t.handle), 'done-auto');
    assert.equal(s.r.store.actions.forTask(t.handle)[0]?.target.includes(DEFAULT_REF), true);
  });

  it('reports false and notes the commits when there is no outbox but a bundle', async () => {
    const s = await setup();
    const { bundle } = await pushable(s);
    const t = s.r.task('mr-comments');
    const out = await s.run(t, { bundle });
    assert.deepEqual(out, { reported: false });
    assert.match(notes(s, t.handle), /wrote no outbox, so nothing was pushed/);
    assert.deepEqual(s.remote.reads, []);
  });

  it('reports false with no note when there is neither outbox nor bundle', async () => {
    const s = await setup();
    const t = s.r.task('mr-comments');
    assert.deepEqual(await s.run(t), { reported: false });
    assert.doesNotMatch(notes(s, t.handle), /outbox/);
  });

  it('escalates a bundle that comes with no push request', async () => {
    const s = await setup();
    const { bundle } = await pushable(s);
    const t = s.r.task('mr-comments');
    await s.run(t, { outbox: json([], DONE), bundle });
    assert.equal(status(s, t.handle), 'needs feedback');
    assert.match(notes(s, t.handle), /did not ask to push them/);
  });

  it('handles the requests but reports false when there is no finish entry', async () => {
    const s = await setup();
    const t = s.r.task('mr-comments');
    const out = await s.run(t, { outbox: json([{ action: 'reply_to_thread', thread: 'd1', body: 'Fixed' }]) });
    assert.deepEqual(out, { reported: false });
    assert.deepEqual(actionNames(s, t.handle), ['reply_to_thread']);
    assert.equal(status(s, t.handle), 'in progress');
  });

  it('escalates the run notes when the agent asks for feedback', async () => {
    const s = await setup();
    const t = s.r.task('mr-comments');
    const out = await s.run(t, { outbox: json([], { status: 'needs feedback', notes: 'Which API do you want?' }) });
    assert.deepEqual(out, { reported: true });
    assert.equal(status(s, t.handle), 'needs feedback');
    assert.match(notes(s, t.handle), /Which API do you want\?/);
  });

  it('includes the run notes with a refusal list', async () => {
    const s = await setup();
    const t = s.r.task('mr-comments');
    await s.run(t, { outbox: json([{ action: 'approve_mr' }], { status: 'done-auto', notes: 'I did everything' }) });
    assert.match(notes(s, t.handle), /I did everything/);
  });

  it('keeps the dry-run mode of the run', async () => {
    const s = await setup();
    const { push, bundle, tip } = await pushable(s);
    const t = s.r.task('mr-comments');
    await s.run(t, { outbox: json([push], DONE), bundle, mode: 'dry-run' });
    assert.equal(s.r.store.actions.forTask(t.handle)[0]?.result, 'would');
    assert.notEqual((await s.r.rgit(['rev-parse', 'feat'])).trim(), tip);
  });

  it('rethrows when Bartleby cannot be read', async () => {
    const s = await setup();
    s.remote.failures.set('readFile', new Error('ssh down'));
    const t = s.r.task('mr-comments');
    await assert.rejects(s.run(t, { outbox: json([], DONE) }), /ssh down/);
    assert.deepEqual(fs.readdirSync(s.root), []);
  });

  describe('finish hooks', () => {
    function family(s: Setup) {
      const parent = s.r.store.tasks.create({
        job: 'mr-comments',
        ref: DEFAULT_REF,
        subject: 'p',
        created_by: 'job',
      });
      const child = s.r.store.tasks.create({
        job: 'mr-comments',
        ref: DEFAULT_REF,
        subject: 'c',
        parent: parent.handle,
        created_by: 'job',
      });
      const run = s.r.store.runs.start({
        task: child.handle,
        host: 'bartleby',
        folder: '/tmp/x',
        job_commit: 'abcdef1',
        job_folder_dirty: false,
      });
      return { parent, child, runId: run.id };
    }

    it('runs the hook while the child is still open, then closes the child and the parent', async () => {
      const s = await setup();
      const { parent, child, runId } = family(s);
      const seen: { status: string; parent: string; outcomes: string[] }[] = [];
      const hooks: FinishHooks = {
        'mr-comments': (task, outcomes) => {
          seen.push({
            status: s.r.store.tasks.get(task.handle).status,
            parent: s.r.store.tasks.get(parent.handle).status,
            outcomes: outcomes.map((o) => o.result),
          });
          return Promise.resolve();
        },
      };
      const out = await s.run(
        { handle: child.handle, runId },
        { outbox: json([{ action: 'reply_to_thread', thread: 'd1', body: 'Fixed' }], DONE), hooks },
      );
      assert.deepEqual(out, { reported: true });
      assert.deepEqual(seen, [{ status: 'in progress', parent: 'new', outcomes: ['done'] }]);
      assert.equal(status(s, child.handle), 'done-auto');
      assert.equal(status(s, parent.handle), 'done-auto');
    });

    it('escalates and keeps the child open when the hook throws', async () => {
      const s = await setup();
      const { child, runId } = family(s);
      const hooks: FinishHooks = { 'mr-comments': () => Promise.reject(new Error('reply failed')) };
      const out = await s.run({ handle: child.handle, runId }, { outbox: json([], DONE), hooks });
      assert.deepEqual(out, { reported: true });
      assert.equal(status(s, child.handle), 'needs feedback');
      assert.match(notes(s, child.handle), /could not finish the task's follow-up: reply failed/);
    });

    it('does not run the hook when the run asks for feedback or a request was refused', async () => {
      const s = await setup();
      let calls = 0;
      const hooks: FinishHooks = {
        'mr-comments': () => {
          calls++;
          return Promise.resolve();
        },
      };
      const a = s.r.task('mr-comments');
      await s.run(a, { outbox: json([], { status: 'needs feedback', notes: 'help' }), hooks });
      const b = s.r.task('mr-comments', 'metarouter/ion!9');
      await s.run(b, { outbox: json([{ action: 'approve_mr' }], DONE), hooks });
      assert.equal(calls, 0);
    });
  });
});
