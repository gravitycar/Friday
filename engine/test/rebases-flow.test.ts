import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { HandbackContext } from '../src/bartleby/handback.js';
import type { HandbackFiles } from '../src/bartleby/protocol.js';
import { createHandbackProcessor } from '../src/handback/processor.js';
import type { JobFile } from '../src/jobs/job-file.js';
import { rebasesChecks } from '../src/jobs/rebases/checks.js';
import { createConflictChild } from '../src/jobs/rebases/conflict-child.js';
import { rebasesFinishHook } from '../src/jobs/rebases/finish-hook.js';
import { encodePromptValues } from '../src/runs/prompt.js';
import { makeBundle } from './support/bundles.js';
import { FakeBartlebyRemote } from './support/fake-bartleby.js';
import { DEFAULT_REF } from './support/gate.js';
import { makeHandbackRig } from './support/handback-rig.js';
import {
  ION,
  SHA_NEW,
  conflicting,
  detailSteps,
  mr,
  rebasesCtx,
  rebasesGitLab,
  rowsOf,
  runRebases,
} from './support/rebases.js';
import { restoreRoot, tempRoot } from './support/temp-root.js';

afterEach(restoreRoot);

describe('conflicts only through the engine', () => {
  it('rebases the conflicting merge request, leaves the behind-only one alone and never merges', async () => {
    const g = rebasesGitLab([mr(1, { status: 'need_rebase' }), conflicting(2)]);
    detailSteps(g.state, `${ION}!2`, [{}, {}, { rebase_in_progress: true }, { sha: SHA_NEW }]);
    const c = rebasesCtx({ fake: g.fake });
    const { applied } = await runRebases(c);

    assert.deepEqual(g.state.rebasePuts, [`${ION}!2`]);
    for (const call of g.fake.calls) {
      if (call.method === 'GET') continue;
      assert.match(call.path, /merge_requests\/2\/rebase$/);
    }
    assert.ok(g.fake.calls.every((call) => !/merge_requests\/1\/rebase/.test(call.path)));
    assert.ok(g.fake.calls.every((call) => !/\/merge$|approve|state_event/.test(call.path)));
    for (const w of g.fake.writes()) assert.doesNotMatch(JSON.stringify(w.body ?? ''), /state_event|merge_when/);
    assert.equal(applied.recorded.length, 1);
    assert.equal(c.store.tasks.get(applied.recorded[0]?.task.handle ?? '').status, 'done-auto');
    assert.equal(c.store.tasks.listOpen('rebases').length, 0);
  });

  it('rebases an approved merge request that conflicts and a draft', async () => {
    const g = rebasesGitLab([conflicting(1, { draft: true }), conflicting(2)]);
    detailSteps(g.state, `${ION}!1`, [{}, {}, { sha: SHA_NEW }]);
    detailSteps(g.state, `${ION}!2`, [{}, {}, { sha: SHA_NEW }]);
    await runRebases(rebasesCtx({ fake: g.fake }));
    assert.deepEqual(g.state.rebasePuts, [`${ION}!1`, `${ION}!2`]);
  });
});

interface Setup {
  mrSha?: string;
  pushNothing?: boolean;
}

async function handbackFlow(o: Setup = {}) {
  tempRoot();
  const r = await makeHandbackRig({
    checks: { rebases: rebasesChecks },
    ...(o.mrSha === undefined ? {} : { mr: { sha: o.mrSha } }),
  });
  const parent = r.store.tasks.create({
    job: 'rebases',
    ref: DEFAULT_REF,
    subject: 'Add audit',
    created_by: 'job',
    prompt: encodePromptValues({
      mr_url: 'https://gitlab.example.invalid/metarouter/ion/-/merge_requests/4657',
      source_branch: 'feat',
      target_branch: 'master',
      last_seen_sha: r.head,
    }),
  });
  r.store.tasks.markInProgress(parent.handle);
  const child = createConflictChild(r.store, r.store.tasks.get(parent.handle), r.head, "GitLab's rebase failed.");
  r.store.tasks.markInProgress(child.handle);
  const run = r.store.runs.start({
    task: child.handle,
    host: 'bartleby',
    folder: '/srv/quickwin/work/x',
    job_commit: 'abcdef1',
    job_folder_dirty: false,
  });

  await r.remote.commit({ 'feature.txt': 'master\n' }, { branch: 'master' });
  await r.work.git(['fetch', 'origin', 'master']);
  await r.work.git(['rebase', 'origin/master']).catch(() => '');
  fs.writeFileSync(path.join(r.work.dir, 'feature.txt'), 'master\none\n');
  await r.work.git(['add', 'feature.txt']);
  await r.work.git(['-c', 'core.editor=true', 'rebase', '--continue']);
  const { file, tip } = await makeBundle(r.work, 'feat', 'master');
  const bundle = fs.readFileSync(file);

  const outbox = Buffer.from(
    JSON.stringify({
      version: 1,
      actions: o.pushNothing === true ? [] : [{ action: 'force_push_branch', branch: 'feat', commit: tip }],
      finish: { status: 'done-auto', notes: 'feature.txt: kept both lines\nTests: npm test passed' },
    }),
  );
  const remote = new FakeBartlebyRemote();
  remote.opts.outbox = outbox;
  remote.opts.bundle = bundle;
  const files: HandbackFiles = {
    outbox: { kind: 'file', size: outbox.length },
    bundle: o.pushNothing === true ? null : { kind: 'file', size: bundle.length },
  };
  const processor = createHandbackProcessor({
    store: r.store,
    gate: r.gate,
    bundles: r.bundles,
    root: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-hb-')), 'handback'),
    hooks: { rebases: rebasesFinishHook() },
  });
  const ctx: HandbackContext = {
    task: r.store.tasks.get(child.handle),
    job: { settings: { mode: 'live' } } as unknown as JobFile,
    runId: run.id,
    runKey: `run-${run.id}`,
    folder: '/srv/quickwin/work/x',
    cloneHead: null,
    files,
    remote,
    log: r.log,
  };
  const out = await processor.process(ctx);
  return { r, parent, child, tip, out };
}

describe('a conflict resolved on Bartleby and pushed with a lease', () => {
  it('force-pushes the rebased tip, closes the child and then the parent done-auto', async () => {
    const { r, parent, child, tip, out } = await handbackFlow();
    assert.deepEqual(out, { reported: true });
    assert.equal((await r.rgit(['rev-parse', 'feat'])).trim(), tip);
    assert.notEqual(tip, r.head);
    assert.deepEqual(rowsOf(r.store, child.handle), ['force_push_branch:done']);
    assert.equal(r.store.tasks.get(child.handle).status, 'done-auto');
    const after = r.store.tasks.get(parent.handle);
    assert.equal(after.status, 'done-auto');
    assert.match(after.notes, /All child tasks closed\./);
    assert.ok(r.fake.calls.every((c) => !/\/merge$|approve|state_event/.test(c.path)));
  });

  it('refuses the push when the branch moved since Friday last saw it and keeps the parent open', async () => {
    const { r, parent, child } = await handbackFlow({ mrSha: 'b'.repeat(40) });
    assert.deepEqual(rowsOf(r.store, child.handle), ['force_push_branch:refused']);
    assert.match(r.store.actions.forTask(child.handle)[0]?.reason ?? '', /moved since Friday last saw it/);
    assert.equal(r.store.tasks.get(child.handle).status, 'needs feedback');
    assert.equal(r.store.tasks.get(parent.handle).status, 'in progress');
    assert.equal((await r.rgit(['rev-parse', 'feat'])).trim(), r.head);
  });

  it('escalates a child that says done-auto without handing back a branch', async () => {
    const { r, parent, child } = await handbackFlow({ pushNothing: true });
    const kid = r.store.tasks.get(child.handle);
    assert.equal(kid.status, 'needs feedback');
    assert.match(kid.notes, /could not finish the task's follow-up: .*handed back no rebased branch/);
    assert.equal(r.store.tasks.get(parent.handle).status, 'in progress');
    assert.equal((await r.rgit(['rev-parse', 'feat'])).trim(), r.head);
  });
});

describe('dry-run end to end', () => {
  it('sends no rebase, opens a child and records would rows', async () => {
    const g = rebasesGitLab([conflicting(5)]);
    const c = rebasesCtx({ fake: g.fake, mode: 'dry-run' });
    const { applied } = await runRebases(c);
    const handle = applied.recorded[0]?.task.handle ?? '';
    assert.equal(g.fake.writes().length, 0);
    assert.deepEqual(rowsOf(c.store, handle), ['rebase_mr:would']);
    assert.equal(c.store.tasks.children(handle)[0]?.run_host, 'bartleby');
  });
});
