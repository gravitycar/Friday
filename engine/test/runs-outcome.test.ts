import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createLogger } from '../src/log.js';
import { applyOutcome, decideOutcome, NO_REPORT_NOTE, type RunEnd } from '../src/runs/outcome.js';
import { StreamParser } from '../src/runs/stream.js';
import { fixtureLines } from './support/fake-claude.js';

function end(name: string, over: Partial<RunEnd> = {}): RunEnd {
  const p = new StreamParser({
    now: () => new Date('2026-12-14T12:00:00Z'),
    log: createLogger({ name: 't', sink: () => undefined }),
  });
  for (const l of fixtureLines(name)) p.push(l);
  return {
    exec: { code: 0, signal: null, stdout: '', stderr: '', timedOut: false, aborted: false, overflowed: false },
    summary: p.summary(),
    reported: false,
    initProblems: null,
    stopReason: null,
    budgetUsd: 5,
    timeoutMs: 60_000,
    stderrTail: '',
    ...over,
  };
}

describe('decideOutcome', () => {
  it('escalates a clean run with no report', () => {
    const d = decideOutcome(end('success'));
    assert.equal(d.outcome, 'no_report');
    assert.equal(d.taskNote, NO_REPORT_NOTE);
  });

  it('leaves a reported run alone but lets init problems win', () => {
    assert.equal(decideOutcome(end('success', { reported: true })).taskAction, 'none');
    assert.equal(decideOutcome(end('success', { reported: true, initProblems: ['bad'] })).outcome, 'failed');
  });

  it('names the budget and the spend', () => {
    const d = decideOutcome(end('budget'));
    assert.equal(d.outcome, 'budget_cap');
    assert.ok(d.taskNote?.includes('$5') && d.taskNote.includes('$5.03'));
  });

  it('requeues on a timed usage limit', () => {
    const d = decideOutcome(end('rate-limited', { exec: { ...end('success').exec, code: 1 } }));
    assert.equal(d.outcome, 'usage_limit');
    assert.equal(d.taskAction, 'requeue');
  });

  it('reports a crash with its stderr', () => {
    const e = end('init-ok', { stderrTail: 'boom', exec: { ...end('success').exec, code: 1 } });
    const d = decideOutcome(e);
    assert.equal(d.outcome, 'failed');
    assert.ok(d.taskNote?.startsWith(NO_REPORT_NOTE) && d.taskNote.includes('boom'));
  });
});

describe('applyOutcome', () => {
  it('does not touch a closed task', async () => {
    const { testStore } = await import('./support/store.js');
    const { store } = testStore();
    const task = store.tasks.create({ job: 'ad-hoc', ref: 'r', subject: 's', created_by: 'mike' });
    const run = store.runs.start({
      task: task.handle,
      host: 'mac',
      folder: '/f',
      job_commit: 'abcdef0123',
      job_folder_dirty: false,
    });
    store.tasks.cancel(task.handle);
    const e = end('success');
    applyOutcome(store, task.handle, run.id, e, decideOutcome(e));
    assert.equal(store.tasks.get(task.handle).status, 'cancelled');
    assert.equal(store.runs.forTask(task.handle)[0]?.cost_usd, 0.12);
  });
});

const exit = (code: number): RunEnd['exec'] => ({ ...end('success').exec, code });

describe('decideOutcome rows', () => {
  it('turns a rejected rate limit event with exit code 1 into a usage limit, not a failure', () => {
    const d = decideOutcome(end('rate-limited', { exec: exit(1) }));
    assert.equal(d.outcome, 'usage_limit');
    assert.equal(d.taskAction, 'requeue');
    assert.ok(d.taskNote?.startsWith("Waiting for Claude's usage limit to reset at "));
  });

  it('keeps a usage limit even when the auth-style result text is present', () => {
    const e = end('rate-limited', { exec: exit(1) });
    assert.equal(e.summary.usageLimit?.resetsAt?.getTime(), 1797209400 * 1000);
    assert.equal(decideOutcome(e).outcome, 'usage_limit');
  });

  it('says about an hour when the reset is unknown', () => {
    const e = end('success', { exec: exit(1) });
    e.summary.usageLimit = { resetsAt: null, kind: 'timed', source: 'api-429' };
    assert.match(decideOutcome(e).taskNote ?? '', /in about an hour/);
  });

  it('escalates a credits limit', () => {
    const e = end('success');
    e.summary.usageLimit = { resetsAt: null, kind: 'credits', source: 'event' };
    const d = decideOutcome(e);
    assert.equal(d.outcome, 'usage_limit');
    assert.equal(d.taskAction, 'escalate');
  });

  it('records a stop from Mike and escalates', () => {
    const d = decideOutcome(end('success', { stopReason: 'stop', exec: { ...exit(143), aborted: true } }));
    assert.equal(d.outcome, 'stopped');
    assert.equal(d.taskNote, 'Stopped by Mike.');
    assert.equal(d.taskAction, 'escalate');
  });

  it('records a cancelled run without a task change', () => {
    const d = decideOutcome(end('success', { stopReason: 'cancelled' }));
    assert.equal(d.outcome, 'stopped');
    assert.equal(d.taskAction, 'none');
  });

  it('refuses to decide a shutdown', () => {
    assert.throws(() => decideOutcome(end('success', { stopReason: 'shutdown' })));
  });

  it('fails a run with no init event even when it exited cleanly', () => {
    const e = end('success');
    e.summary.init = null;
    const d = decideOutcome(e);
    assert.equal(d.outcome, 'failed');
    assert.ok(d.taskNote?.startsWith(NO_REPORT_NOTE));
    assert.match(d.taskNote ?? '', /no start-up event/);
  });

  it('puts init problems ahead of a usage limit and a stop', () => {
    const d = decideOutcome(end('rate-limited', { initProblems: ['The plugin x loaded.'], stopReason: 'stop' }));
    assert.equal(d.outcome, 'failed');
    assert.match(d.taskNote ?? '', /did not start safely: The plugin x loaded\./);
  });

  it('names the failure detail in order: timeout, overflow, spawn error, result text, stderr, code', () => {
    const base = end('init-ok');
    const note = (over: Partial<RunEnd>): string => decideOutcome({ ...base, ...over }).taskNote ?? '';
    assert.match(note({ exec: { ...exit(143), timedOut: true }, timeoutMs: 120_000 }), /timed out after 2 minutes/);
    assert.match(note({ exec: { ...exit(1), overflowed: true } }), /more output than the engine allows/);
    assert.match(note({ exec: { ...exit(-1), spawnError: 'ENOENT' } }), /could not be started: ENOENT/);
    assert.match(note({ exec: exit(1) }), /exited with code 1/);
    const withResult = end('auth-failure', { exec: exit(1) });
    assert.match(decideOutcome(withResult).taskNote ?? '', /Not logged in/);
  });

  it('fails an error result with exit code 0 rather than reporting no_report', () => {
    const d = decideOutcome(end('auth-failure'));
    assert.equal(d.outcome, 'failed');
  });

  it('fails a timed-out run that printed a clean result', () => {
    const d = decideOutcome(end('success', { exec: { ...exit(0), timedOut: true } }));
    assert.equal(d.outcome, 'failed');
  });
});

describe('applyOutcome rows', () => {
  async function seeded(): Promise<{ store: import('../src/store/index.js').Store; handle: string; runId: number }> {
    const { testStore } = await import('./support/store.js');
    const { store } = testStore();
    const task = store.tasks.create({ job: 'ad-hoc', ref: 'r', subject: 's', created_by: 'mike' });
    const run = store.runs.start({
      task: task.handle,
      host: 'mac',
      folder: '/f',
      job_commit: 'abcdef0123',
      job_folder_dirty: false,
    });
    return { store, handle: task.handle, runId: run.id };
  }

  it('records the cost and session and escalates a no-report run', async () => {
    const { store, handle, runId } = await seeded();
    const e = end('success');
    applyOutcome(store, handle, runId, e, decideOutcome(e));
    const run = store.runs.forTask(handle)[0];
    assert.equal(run?.outcome, 'no_report');
    assert.equal(run?.cost_usd, 0.12);
    assert.equal(run?.session_id, 'sess-1');
    assert.equal(store.tasks.get(handle).status, 'needs feedback');
    assert.ok(store.tasks.get(handle).notes.includes(NO_REPORT_NOTE));
  });

  it('requeues a task on a timed usage limit', async () => {
    const { store, handle, runId } = await seeded();
    const e = end('rate-limited', { exec: exit(1) });
    applyOutcome(store, handle, runId, e, decideOutcome(e));
    assert.equal(store.runs.forTask(handle)[0]?.outcome, 'usage_limit');
    assert.notEqual(store.tasks.get(handle).status, 'needs feedback');
    assert.ok(store.tasks.get(handle).notes.includes("Waiting for Claude's usage limit"));
  });

  it('leaves a reported task untouched', async () => {
    const { store, handle, runId } = await seeded();
    const before = store.tasks.get(handle);
    const e = end('success', { reported: true });
    applyOutcome(store, handle, runId, e, decideOutcome(e));
    assert.equal(store.runs.forTask(handle)[0]?.outcome, 'reported');
    assert.equal(store.tasks.get(handle).status, before.status);
    assert.equal(store.tasks.get(handle).notes, before.notes);
  });

  it('keeps a cancelled task closed with unchanged notes while the run ends stopped', async () => {
    const { store, handle, runId } = await seeded();
    store.tasks.cancel(handle);
    const before = store.tasks.get(handle);
    const e = end('success', { stopReason: 'cancelled' });
    applyOutcome(store, handle, runId, e, decideOutcome(e));
    assert.equal(store.runs.forTask(handle)[0]?.outcome, 'stopped');
    assert.equal(store.tasks.get(handle).status, 'cancelled');
    assert.equal(store.tasks.get(handle).notes, before.notes);
  });

  it('rolls the run cost into the task', async () => {
    const { store, handle, runId } = await seeded();
    const e = end('budget');
    applyOutcome(store, handle, runId, e, decideOutcome(e));
    assert.equal(store.runs.forTask(handle)[0]?.outcome, 'budget_cap');
    assert.equal(store.tasks.get(handle).cost_usd, 5.03);
  });
});
