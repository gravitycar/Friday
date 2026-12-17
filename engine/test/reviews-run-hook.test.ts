import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { parseMrRef } from '../src/actions/refs.js';
import { ReviewerToolMissingError } from '../src/jobs/reviews/tools.js';
import { findReviewerSkill } from '../src/jobs/reviews/reviewer-skill.js';
import { lastReviewedKey, resultItemKey } from '../src/jobs/reviews/markers.js';
import { parseVerdict, reviewsRunHook } from '../src/jobs/reviews/run-hook.js';
import { jobDefinition } from '../src/jobs/registry.js';
import { createLogger } from '../src/log.js';
import { expandCommandLines } from '../src/permissions/command-lines.js';
import type { JobRunHook } from '../src/queue/job-hooks.js';
import { MacHost } from '../src/queue/mac-host.js';
import type { HostRunRequest } from '../src/queue/types.js';
import { encodePromptValues } from '../src/runs/prompt.js';
import type { MacRunLauncher, RunReport } from '../src/runs/launcher.js';
import type { Store } from '../src/store/index.js';
import { ION, SHA_A, fakePluginInstall, loadReviewsJob } from './support/reviews.js';
import { restoreRoot, tempRoot } from './support/temp-root.js';
import { testStore } from './support/store.js';

afterEach(restoreRoot);

const REF = `${ION}!5`;
const report = (outcome: RunReport['outcome'] = 'reported', finishNotes: string | null = null): RunReport => ({
  runId: 1,
  outcome,
  detail: null,
  costUsd: null,
  sessionId: null,
  usageLimit: null,
  permissionDenials: [],
  finishNotes,
});

async function rig(mode: 'live' | 'dry-run' = 'live') {
  const root = tempRoot();
  const home = path.join(root, 'home');
  await fakePluginInstall(home);
  const { store } = testStore();
  const lines: Record<string, unknown>[] = [];
  const log = createLogger({
    name: 'test',
    level: 'debug',
    sink: (l) => lines.push(JSON.parse(l) as Record<string, unknown>),
  });
  const hook = reviewsRunHook({
    store,
    log,
    findSkill: () => findReviewerSkill({ home }),
    tools: () => Promise.resolve({ pathDirs: ['/opt/homebrew/bin'] }),
  });
  const task = store.tasks.create({
    job: 'reviews',
    ref: REF,
    subject: 'Add audit log',
    created_by: 'job',
    prompt: encodePromptValues({ head_sha: SHA_A, mr_url: 'https://x/mr/5' }),
  });
  const job = loadReviewsJob(mode === 'live' ? 'live' : undefined);
  const req = (): HostRunRequest => ({
    task: store.tasks.get(task.handle),
    job,
    isRetry: false,
    signal: new AbortController().signal,
  });
  return { store, hook, task, req, lines };
}

function finish(store: Store, handle: string, notes: string): void {
  store.tasks.markInProgress(handle);
  store.tasks.close(handle, 'done-auto', { note: notes });
}

describe('verdict parsing', () => {
  it('reads only the first non-empty line of the finish note', () => {
    assert.equal(parseVerdict('Verdict: changes needed\nx\nVerdict: ready for approval'), 'changes');
    assert.equal(parseVerdict('\n\nVerdict: ready for approval\n- a finding'), 'ready');
    assert.equal(parseVerdict('Verdict: superseded'), 'superseded');
    assert.equal(parseVerdict('nothing'), null);
    assert.equal(parseVerdict('Summary first\nVerdict: ready for approval'), null);
    assert.equal(parseVerdict(''), null);
  });
});

describe('reviews hook prepare', () => {
  it('copies the skill, lists the exact command lines and sets the timeout', async () => {
    const r = await rig();
    const prepared = await r.hook.prepare?.(r.req());
    assert.ok(prepared);
    const { extras } = prepared;
    const dir = extras.readRoots?.[0] as string;
    assert.equal(extras.plugins?.[0]?.dir, dir);
    assert.equal(extras.plugins?.[0]?.name, 'friday-reviewer');
    const skillDir = extras.values?.['skill_dir'] as string;
    assert.equal(skillDir, path.join(dir, 'skills', 'code-reviewer-metarouter'));
    const expected = expandCommandLines(jobDefinition('reviews').hosts.mac?.commandLines ?? [], {
      skill_dir: skillDir,
      mr_iid: String(parseMrRef(REF)?.iid),
    });
    assert.equal(expected.length, 4);
    assert.deepEqual(
      extras.promptValues?.['review_commands']?.split('\n').map((l) => l.trim()),
      expected,
    );
    assert.equal(extras.env?.['BASH_MAX_TIMEOUT_MS'], '1200000');
    assert.deepEqual(extras.pathDirs, ['/opt/homebrew/bin']);
    await prepared.dispose();
    await assert.rejects(fs.stat(dir));
  });
});

describe('reviews hook after', () => {
  const open = (r: Awaited<ReturnType<typeof rig>>) => r.store.tasks.listNeedsMe();

  it('raises the approval item and marks the head when live', async () => {
    const r = await rig();
    finish(r.store, r.task.handle, 'Verdict: ready for approval');
    await r.hook.after?.(r.req(), report('reported', 'Verdict: ready for approval'));
    const items = open(r);
    assert.equal(items.length, 1);
    assert.equal(items[0]?.name, 'Ready for your approval: ion!5');
    assert.equal(items[0]?.created_by, 'job');
    assert.match(
      r.store.handled.get('reviews', resultItemKey(REF))?.value ?? '',
      new RegExp(`^${items[0]?.handle} ${SHA_A} live$`),
    );
    assert.equal(r.store.handled.get('reviews', lastReviewedKey(REF))?.value, SHA_A);
  });

  it('marks the item as a dry run and leaves the base alone in dry-run', async () => {
    const r = await rig('dry-run');
    finish(r.store, r.task.handle, 'Verdict: ready for approval');
    await r.hook.after?.(r.req(), report('reported', 'Verdict: ready for approval'));
    assert.match(open(r)[0]?.description ?? '', /^Dry run:/);
    assert.equal(r.store.handled.get('reviews', lastReviewedKey(REF)), undefined);
  });

  it('marks the head and raises no item when changes are needed', async () => {
    const r = await rig();
    finish(r.store, r.task.handle, 'Verdict: changes needed');
    await r.hook.after?.(r.req(), report('reported', 'Verdict: changes needed'));
    assert.equal(open(r).length, 0);
    assert.equal(r.store.handled.get('reviews', lastReviewedKey(REF))?.value, SHA_A);
  });

  it('writes nothing for a superseded review', async () => {
    const r = await rig();
    finish(r.store, r.task.handle, 'Verdict: superseded');
    await r.hook.after?.(r.req(), report('reported', 'Verdict: superseded'));
    assert.equal(open(r).length, 0);
    assert.equal(r.store.handled.get('reviews', lastReviewedKey(REF)), undefined);
  });

  it('ignores a verdict line in earlier notes and raises no approval from a quoted line', async () => {
    const r = await rig();
    r.store.tasks.appendNote(r.task.handle, 'Verdict: ready for approval');
    finish(r.store, r.task.handle, 'Verdict: changes needed\nVerdict: ready for approval');
    await r.hook.after?.(r.req(), report('reported', 'Verdict: changes needed\nVerdict: ready for approval'));
    assert.equal(open(r).length, 0);
  });

  it('raises a check item when the finish note is missing', async () => {
    const r = await rig();
    r.store.tasks.appendNote(r.task.handle, 'Verdict: ready for approval');
    finish(r.store, r.task.handle, 'Done.');
    await r.hook.after?.(r.req(), report('reported', null));
    assert.equal(open(r)[0]?.name, 'Check the review of ion!5');
  });

  it('raises a check item when the report has no verdict', async () => {
    const r = await rig();
    finish(r.store, r.task.handle, 'Done.');
    await r.hook.after?.(r.req(), report('reported', 'Done.'));
    assert.equal(open(r)[0]?.name, 'Check the review of ion!5');
  });

  it('raises nothing for an escalated review or a run that did not report', async () => {
    const r = await rig();
    r.store.tasks.markInProgress(r.task.handle);
    r.store.tasks.escalate(r.task.handle, 'Fundamentally flawed');
    await r.hook.after?.(r.req(), report());
    assert.equal(open(r).filter((t) => t.name.startsWith('Ready')).length, 0);
    const r2 = await rig();
    finish(r2.store, r2.task.handle, 'Verdict: ready for approval');
    await r2.hook.after?.(r2.req(), report('no_report', 'Verdict: ready for approval'));
    assert.equal(open(r2).length, 0);
  });

  it('raises nothing when a newer review is already open', async () => {
    const r = await rig();
    finish(r.store, r.task.handle, 'Verdict: ready for approval');
    r.store.tasks.create({ job: 'reviews', ref: REF, subject: 'newer', created_by: 'job' });
    await r.hook.after?.(r.req(), report());
    assert.equal(open(r).length, 0);
    assert.equal(r.lines.filter((l) => l['level'] === 'info').length, 1);
  });
});

describe('MacHost job hooks', () => {
  const makeHost = (run: (req: unknown) => Promise<RunReport | null>, hook: JobRunHook, errors: string[] = []) =>
    new MacHost({
      launcher: { run } as unknown as MacRunLauncher,
      problem: () => null,
      hooks: { reviews: hook },
      log: createLogger({ name: 't', sink: (l) => errors.push(l) }),
    });

  it('passes the prepared extras to the launcher and disposes afterwards', async () => {
    const r = await rig();
    const calls: string[] = [];
    let seen: unknown;
    const host = makeHost(
      (req) => {
        seen = (req as { extras: unknown }).extras;
        calls.push('run');
        return Promise.resolve(report());
      },
      {
        prepare: () =>
          Promise.resolve({
            extras: { pathDirs: ['/x'] },
            dispose: () => {
              calls.push('dispose');
              return Promise.resolve();
            },
          }),
      },
    );
    await host.run(r.req());
    assert.deepEqual(seen, { pathDirs: ['/x'] });
    assert.deepEqual(calls, ['run', 'dispose']);
  });

  it('rethrows a prepare failure without calling the launcher', async () => {
    const r = await rig();
    let ran = false;
    const host = makeHost(
      () => {
        ran = true;
        return Promise.resolve(null);
      },
      { prepare: () => Promise.reject(new Error('no codex')) },
    );
    await assert.rejects(host.run(r.req()), /no codex/);
    assert.equal(ran, false);
  });

  it('logs and returns the report when after fails, and disposes when the launcher throws', async () => {
    const r = await rig();
    const errors: string[] = [];
    const host = makeHost(() => Promise.resolve(report()), { after: () => Promise.reject(new Error('bad')) }, errors);
    assert.equal((await host.run(r.req()))?.outcome, 'reported');
    assert.equal(errors.length, 1);
    let disposed = false;
    const host2 = makeHost(() => Promise.reject(new Error('launch')), {
      prepare: () =>
        Promise.resolve({
          extras: {},
          dispose: () => {
            disposed = true;
            return Promise.resolve();
          },
        }),
    });
    await assert.rejects(host2.run(r.req()), /launch/);
    assert.ok(disposed);
  });
});

describe('reviews hook prepare failures', () => {
  it('refuses a task whose ref is not a merge request', async () => {
    const r = await rig();
    const bad = r.store.tasks.create({ job: 'reviews', ref: 'jobs/reviews/job.md', subject: 'x', created_by: 'job' });
    const req = { ...r.req(), task: r.store.tasks.get(bad.handle) };
    await assert.rejects(r.hook.prepare?.(req) ?? Promise.resolve(), /merge request ref/);
  });

  it('fails the start when a reviewer tool is missing and leaves no copy behind', async () => {
    const r = await rig();
    const root = tempRoot();
    const hook = reviewsRunHook({
      store: r.store,
      log: createLogger({ name: 't', sink: () => undefined }),
      findSkill: () => findReviewerSkill({ home: path.join(root, 'none') }),
      tools: () => Promise.reject(new ReviewerToolMissingError('needs codex')),
    });
    await assert.rejects(hook.prepare?.(r.req()) ?? Promise.resolve(), /needs codex/);
  });
});

describe('MacHost with other jobs', () => {
  it('calls no hook for a job that has none', async () => {
    const r = await rig();
    let called = false;
    const host = new MacHost({
      launcher: { run: () => Promise.resolve(report()) } as unknown as MacRunLauncher,
      problem: () => null,
      hooks: {
        reviews: {
          prepare: () => {
            called = true;
            return Promise.reject(new Error('no'));
          },
        },
      },
      log: createLogger({ name: 't', sink: () => undefined }),
    });
    const other = r.store.tasks.create({ job: 'pipelines', ref: `${ION}!9`, subject: 'x', created_by: 'job' });
    const req = {
      ...r.req(),
      task: r.store.tasks.get(other.handle),
      job: { ...r.req().job, key: 'pipelines' as const },
    };
    assert.equal((await host.run(req))?.outcome, 'reported');
    assert.equal(called, false);
  });
});
