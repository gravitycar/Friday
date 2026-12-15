import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { McpFixRequest } from '../src/api/contract.js';
import type { HandbackContext } from '../src/bartleby/handback.js';
import type { HandbackFiles } from '../src/bartleby/protocol.js';
import { createHandbackProcessor } from '../src/handback/processor.js';
import type { JobFile } from '../src/jobs/job-file.js';
import { mrCommentsChecks } from '../src/jobs/mr-comments/checks.js';
import { createFixChild } from '../src/jobs/mr-comments/fix-child.js';
import { mrCommentsFinishHook } from '../src/jobs/mr-comments/finish-hook.js';
import { mrCommentsPrecheck } from '../src/jobs/mr-comments/precheck.js';
import { promptValues } from '../src/runs/prompt.js';
import { applyFindings } from '../src/scheduler/findings.js';
import { ALL_JOB_FILES } from './support/api.js';
import { makeBundle } from './support/bundles.js';
import { FakeBartlebyRemote } from './support/fake-bartleby.js';
import { DEFAULT_REF } from './support/gate.js';
import { makeHandbackRig } from './support/handback-rig.js';
import { testMcp } from './support/mcp.js';
import {
  ANA,
  MIKE,
  TESTS_PROJECT,
  TESTS_REPO,
  commentsCtx,
  commentsGitLab,
  commentsRoutes,
  note,
  sortParent,
  thread,
} from './support/mr-comments.js';
import { restoreRoot, tempRoot } from './support/temp-root.js';

afterEach(restoreRoot);

const LIVE_JOB = `---
name: MR Comments
enabled: true
mode: live
schedule: "0 7-17 * * 1-5"
timezone: America/Los_Angeles
model: opus
budget_usd: 5
---
Threads {{threads}} on {{mr_url}} for {{task_name}}, branch {{source_branch}}, head {{head_sha}}, role {{role}}, plan {{fix_plan}}, ids {{thread_ids}}, target {{target_branch}}.
`;

const mikeNote = (id: number, text: string) => note(id, MIKE, `[friday-test] ${text}`);

describe('comment sorting through the engine', () => {
  it('awards and resolves praise, leaves disapproval alone, and opens a Bartleby fix child for the nit', async () => {
    const mrs = [
      {
        project: TESTS_PROJECT,
        iid: 3,
        discussions: [
          thread('aa', [mikeNote(11, 'LGTM, nice work')]),
          thread('bb', [mikeNote(21, 'please rename x to count')]),
          thread('dd', [mikeNote(31, 'I will not approve this approach')]),
        ],
      },
    ];
    const { routes } = commentsRoutes(mrs);
    const rig = await testMcp({
      files: { ...ALL_JOB_FILES, 'jobs/mr-comments/job.md': LIVE_JOB },
      gitlabRoutes: routes,
      gateChecks: { 'mr-comments': mrCommentsChecks },
      fixRequests: (store) => ({ 'mr-comments': (task, fix) => createFixChild(store, task, fix) }),
    });
    try {
      const c = commentsCtx({ fake: rig.fakeGitLab, store: rig.store, repos: [TESTS_REPO] });
      const result = await mrCommentsPrecheck(c.ctx);
      const applied = applyFindings(c.store, c.job, c.ctx.repos, result.findings);
      await result.after?.(applied.recorded, c.ctx);
      const parent = applied.recorded[0]?.task;
      assert.ok(parent);
      assert.equal(promptValues(parent)['thread_ids'], 'aa,bb,dd');
      rig.store.tasks.markInProgress(parent.handle);
      const { token } = rig.boundRun(parent, 'live');
      const agent = rig.engine(token);

      const award = await agent.call('mcp.action', {
        action: 'award_emoji',
        request: { thread: 'aa', note: 11, name: 'thumbsup' },
      });
      const resolve = await agent.call('mcp.action', { action: 'resolve_thread', request: { thread: 'aa' } });
      assert.equal(award.result, 'done');
      assert.equal(resolve.result, 'done');

      const fix: McpFixRequest = {
        summary: 'rename',
        threads: [{ thread: 'bb', plan: 'Rename x to count in src/a.ts; a.test.ts covers it.' }],
      };
      const fin = await agent.call('mcp.finishTask', {
        status: 'needs feedback',
        notes:
          'Thread dd: disapproval from ana, I will not approve this approach.\nThread aa: praised\nThread bb: fix requested',
        fix,
      });

      assert.equal(fin.task.status, 'needs feedback');
      assert.equal(fin.fix_task, 'Fix threads friday-tests!3, rename');
      const actions = rig.store.actions.forTask(parent.handle);
      assert.deepEqual(
        actions.map((a) => `${a.action}:${a.result}`),
        ['award_emoji:done', 'resolve_thread:done'],
      );
      assert.ok(actions.every((a) => !a.target.includes('dd')));
      const kids = rig.store.tasks.children(parent.handle);
      assert.equal(kids.length, 1);
      assert.equal(kids[0]?.run_host, 'bartleby');
      assert.equal(promptValues(kids[0] as never)['source_branch'], 'branch-3');
      assert.match(rig.store.tasks.get(parent.handle).notes, /Thread dd: disapproval/);

      const paths = rig.fakeGitLab.writes().map((w) => w.path);
      assert.equal(paths.length, 2);
      for (const p of paths) assert.doesNotMatch(p, /state_event|merge$|\/merge\b|approve$/);
      for (const w of rig.fakeGitLab.writes()) assert.doesNotMatch(JSON.stringify(w.body ?? ''), /state_event/);
    } finally {
      await rig.close();
    }
  });
});

interface FixSetup {
  escalateParent: boolean;
  threadIds?: string[];
  fixThread?: string;
  whileFixRuns?: (r: Awaited<ReturnType<typeof makeHandbackRig>>) => Promise<void>;
}

async function pushFlow(o: FixSetup) {
  tempRoot();
  const r = await makeHandbackRig({ checks: { 'mr-comments': mrCommentsChecks } });
  const hookLog = r.log;
  const parent = sortParent(r.store, o.threadIds ?? ['d1'], { ref: DEFAULT_REF });
  r.store.tasks.markInProgress(parent.handle);
  if (o.escalateParent) r.store.tasks.escalate(parent.handle, 'thread dd left for Mike');
  const child = createFixChild(r.store, r.store.tasks.get(parent.handle), {
    summary: 'rename',
    threads: [{ thread: o.fixThread ?? 'd1', plan: 'Rename x to count; a.test.ts covers it.' }],
  });
  r.store.tasks.markInProgress(child.handle);
  const run = r.store.runs.start({
    task: child.handle,
    host: 'bartleby',
    folder: '/srv/quickwin/work/x',
    job_commit: 'abcdef1',
    job_folder_dirty: false,
  });
  const tip = await r.work.commit({ 'feature.txt': 'two\n' });
  const { file } = await makeBundle(r.work, 'feat', 'master');
  const bundle = fs.readFileSync(file);
  const outbox = Buffer.from(
    JSON.stringify({
      version: 1,
      actions: [{ action: 'push_branch', branch: 'feat', commit: tip }],
      finish: { status: 'done-auto', notes: `Thread ${o.fixThread ?? 'd1'}: renamed x to count` },
    }),
  );
  const remote = new FakeBartlebyRemote();
  remote.opts.outbox = outbox;
  remote.opts.bundle = bundle;
  const files: HandbackFiles = {
    outbox: { kind: 'file', size: outbox.length },
    bundle: { kind: 'file', size: bundle.length },
  };
  const processor = createHandbackProcessor({
    store: r.store,
    gate: r.gate,
    bundles: r.bundles,
    root: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-hb-')), 'handback'),
    hooks: { 'mr-comments': mrCommentsFinishHook({ store: r.store, gate: r.gate, log: hookLog }) },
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
  await o.whileFixRuns?.(r);
  const out = await processor.process(ctx);
  return { r, parent, child, tip, out };
}

describe('a fix pushed from Bartleby, then the parent replies', () => {
  it('pushes the bundle, then replies and resolves as the parent, and keeps an escalated parent open', async () => {
    const { r, parent, child, tip, out } = await pushFlow({ escalateParent: true });
    assert.deepEqual(out, { reported: true });
    assert.equal((await r.rgit(['rev-parse', 'feat'])).trim(), tip);
    const push = r.store.actions.forTask(child.handle);
    assert.deepEqual(
      push.map((a) => `${a.action}:${a.result}`),
      ['push_branch:done'],
    );
    const rows = r.store.actions.forTask(parent.handle);
    assert.deepEqual(
      rows.map((a) => `${a.action}:${a.result}`),
      ['reply_to_thread:done', 'resolve_thread:done'],
    );
    assert.ok((push[0]?.at ?? '') < (rows[0]?.at ?? ''));
    assert.ok((rows[0]?.at ?? '') < (rows[1]?.at ?? ''));
    assert.match(rows[0]?.detail ?? '', new RegExp(`Fixed in ${tip.slice(0, 8)}: renamed x to count`));
    assert.equal(r.store.tasks.get(child.handle).status, 'done-auto');
    const after = r.store.tasks.get(parent.handle);
    assert.equal(after.status, 'needs feedback');
    assert.match(after.notes, /All child tasks closed\./);
  });

  it('still replies and resolves when a reviewer adds a thread while the fix runs', async () => {
    const mr = {
      project: 'metarouter/ion',
      iid: 4657,
      discussions: [
        thread('dd', [note(31, ANA, 'I will not approve this')]),
        thread('d1', [note(21, ANA, 'rename x to count')]),
        thread('ee', [note(41, ANA, 'one more thing')]),
      ],
    };
    let seen = -1;
    const { r, parent, child } = await pushFlow({
      escalateParent: true,
      threadIds: ['dd', 'd1'],
      fixThread: 'd1',
      whileFixRuns: async (rig) => {
        const { fake } = commentsGitLab([mr]);
        const c = commentsCtx({ fake, store: rig.store });
        seen = (await mrCommentsPrecheck(c.ctx)).findings.length;
      },
    });
    assert.equal(seen, 0);
    assert.equal(r.store.tasks.get(child.handle).status, 'done-auto');
    assert.deepEqual(
      r.store.actions.forTask(parent.handle).map((a) => `${a.action}:${a.result}`),
      ['reply_to_thread:done', 'resolve_thread:done'],
    );
    assert.ok(r.store.actions.forTask(parent.handle).every((a) => a.target.includes('d1')));
    assert.equal(r.store.tasks.get(parent.handle).status, 'needs feedback');
    const c2 = commentsCtx({ fake: commentsGitLab([mr]).fake, store: r.store });
    r.store.tasks.close(parent.handle, 'done', { note: 'Mike handled dd' });
    const next = await mrCommentsPrecheck(c2.ctx);
    assert.equal(next.findings.length, 1);
    assert.match(String(next.findings[0]?.values['thread_ids']), /ee/);
  });

  it('closes the parent done-auto when nothing was escalated', async () => {
    const { r, parent, child } = await pushFlow({ escalateParent: false });
    assert.equal(r.store.tasks.get(child.handle).status, 'done-auto');
    const after = r.store.tasks.get(parent.handle);
    assert.equal(after.status, 'done-auto');
    assert.deepEqual(
      r.store.actions.forTask(parent.handle).map((a) => `${a.action}:${a.result}`),
      ['reply_to_thread:done', 'resolve_thread:done'],
    );
  });
});
