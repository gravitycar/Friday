import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { BartlebyRunnerError, BartlebyUnreachableError } from '../src/bartleby/errors.js';
import {
  BartlebyHost,
  READY_TTL_MS,
  RESUME_REASON,
  RESUME_WAIT_EXPIRED_NOTE,
  UNREACHABLE_REASON,
  WAITING_NOTE,
  WAIT_EXPIRED_NOTE,
  WAIT_LIMIT_MS,
} from '../src/bartleby/host.js';
import type { BartlebyRunLauncher } from '../src/bartleby/launcher.js';
import { createLogger } from '../src/log.js';
import type { HostRunRequest } from '../src/queue/types.js';
import type { RunReport } from '../src/runs/launcher.js';
import type { TaskRecord } from '../src/store/index.js';
import { FakeBartlebyRemote, type FakeBartlebyOptions } from './support/fake-bartleby.js';
import { FakeClock } from './support/fake-clock.js';
import { testStore } from './support/store.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(() => {
  restoreRoot();
});

const HOUR = 60 * 60_000;
const MINUTE = 60_000;

interface Deferred {
  req: HostRunRequest;
  finish(): void;
}

function setup(opts: FakeBartlebyOptions = {}) {
  const { store } = testStore();
  const clock = new FakeClock('2026-12-14T16:00:00.000Z');
  const remote = new FakeBartlebyRemote(opts);
  const logs: string[] = [];
  const started: Deferred[] = [];
  const launcher = {
    run: (req: HostRunRequest): Promise<RunReport | null> =>
      new Promise((resolve) => {
        started.push({ req, finish: () => resolve(null) });
      }),
  } as unknown as BartlebyRunLauncher;
  const host = new BartlebyHost({
    launcher,
    remote,
    store,
    clock,
    log: createLogger({ name: 'test', sink: (l) => logs.push(l) }),
  });
  const task = (ref: string): TaskRecord =>
    store.tasks.create({ job: 'ad-hoc', ref, subject: ref, created_by: 'mike', prompt: 'x' });
  const notes = (t: TaskRecord): string[] =>
    store.tasks
      .get(t.handle)
      .notes.split('\n')
      .filter((l) => l.includes(WAITING_NOTE));
  const marker = (t: TaskRecord): string | null | undefined =>
    store.handled.get(t.job, `bartleby-wait:${t.handle}`)?.value;
  const pings = (): number => remote.calls.filter((c) => c === 'ping').length;
  return { store, clock, remote, logs, started, host, task, notes, marker, pings };
}

const down = (): BartlebyUnreachableError => new BartlebyUnreachableError('no answer');

describe('BartlebyHost waiting for Bartleby', () => {
  it('writes the waiting note once and pings once a minute', async () => {
    const s = setup();
    s.remote.failures.set('ping', down());
    const t = s.task('a-1');
    for (let i = 0; i < 3; i++) assert.equal(await s.host.ready([t]), UNREACHABLE_REASON);
    assert.equal(s.pings(), 1);
    assert.equal(s.notes(t).length, 1);
    await s.clock.advance(READY_TTL_MS + 1);
    assert.equal(await s.host.ready([t]), UNREACHABLE_REASON);
    assert.equal(s.pings(), 2);
    assert.equal(s.notes(t).length, 1);
    assert.equal(s.store.tasks.get(t.handle).status, 'new');
  });

  it('notes every waiting task separately', async () => {
    const s = setup();
    s.remote.failures.set('ping', down());
    const a = s.task('a-1');
    const b = s.task('b-1');
    await s.host.ready([a, b]);
    assert.equal(s.notes(a).length, 1);
    assert.equal(s.notes(b).length, 1);
  });

  it('hands the task to Mike after 24 hours without an answer', async () => {
    const s = setup();
    s.remote.failures.set('ping', down());
    const t = s.task('a-1');
    await s.host.ready([t]);
    await s.clock.advance(WAIT_LIMIT_MS - MINUTE);
    await s.host.ready([t]);
    assert.equal(s.store.tasks.get(t.handle).status, 'new');
    await s.clock.advance(2 * MINUTE);
    await s.host.ready([t]);
    const row = s.store.tasks.get(t.handle);
    assert.equal(row.status, 'needs feedback');
    assert.ok(row.notes.includes(WAIT_EXPIRED_NOTE));
    assert.ok(!row.notes.includes(RESUME_WAIT_EXPIRED_NOTE));
  });

  it('starts a new 24 hours after Bartleby answered in between', async () => {
    const s = setup();
    s.remote.failures.set('ping', down());
    const t = s.task('a-1');
    await s.host.ready([t]);
    await s.clock.advance(HOUR);
    s.remote.failures.delete('ping');
    assert.equal(await s.host.ready([t]), null);
    assert.equal(s.marker(t), null);
    await s.clock.advance(23 * HOUR);
    s.remote.failures.set('ping', down());
    await s.host.ready([t]);
    const row = s.store.tasks.get(t.handle);
    assert.equal(row.status, 'new');
    assert.ok(!row.notes.includes(WAIT_EXPIRED_NOTE));
    assert.equal(s.notes(t).length, 2);
  });

  it('returns the runner message when the runner is out of date and logs it', async () => {
    const s = setup();
    s.remote.failures.set('ping', new BartlebyRunnerError('ping', 0, '', "Bartleby's runner is out of date."));
    const t = s.task('a-1');
    assert.equal(await s.host.ready([t]), "Bartleby's runner is out of date.");
    assert.equal(await s.host.reachable(), false);
    assert.ok(s.logs.some((l) => l.includes('Bartleby ping failed')));
  });

  it('shares one probe between reachable and ready', async () => {
    const s = setup();
    assert.equal(await s.host.reachable(), true);
    assert.equal(await s.host.ready([]), null);
    assert.equal(s.pings(), 1);
  });

  it('sweeps leftover run files on the first good ping only', async () => {
    const s = setup();
    await s.host.ready([]);
    await s.clock.advance(READY_TTL_MS + 1);
    await s.host.ready([]);
    assert.equal(s.remote.calls.filter((c) => c === 'sweepRunFiles').length, 1);
  });

  it('tries the sweep again when it failed', async () => {
    const s = setup();
    s.remote.failures.set('sweepRunFiles', new Error('busy'));
    assert.equal(await s.host.ready([]), null);
    s.remote.failures.delete('sweepRunFiles');
    await s.clock.advance(READY_TTL_MS + 1);
    await s.host.ready([]);
    assert.equal(s.remote.calls.filter((c) => c === 'sweepRunFiles').length, 2);
    assert.ok(s.logs.some((l) => l.includes('could not sweep leftover run files')));
  });
});

describe('BartlebyHost leftover run file sweep', () => {
  it('does not sweep while a run is active after a failed first sweep', async () => {
    const s = setup();
    s.remote.failures.set('sweepRunFiles', new Error('busy'));
    assert.equal(await s.host.ready([]), null);
    s.remote.failures.delete('sweepRunFiles');
    const t = s.task('a-1');
    const running = s.host.run({
      task: t,
      job: {} as HostRunRequest['job'],
      isRetry: false,
      signal: new AbortController().signal,
    });
    await s.clock.advance(READY_TTL_MS + 1);
    assert.equal(await s.host.ready([]), null);
    assert.equal(await s.host.reachable(), true);
    assert.equal(s.remote.calls.filter((c) => c === 'sweepRunFiles').length, 1);
    s.started[0]?.finish();
    await running;
    await s.clock.advance(READY_TTL_MS + 1);
    await s.host.ready([]);
    assert.equal(s.remote.calls.filter((c) => c === 'sweepRunFiles').length, 2);
  });
});

describe('BartlebyHost while a run holds the lock', () => {
  it('answers ready at once without asking Bartleby', async () => {
    const s = setup();
    assert.equal(await s.host.ready([]), null);
    const t = s.task('a-1');
    const running = s.host.run({
      task: t,
      job: {} as HostRunRequest['job'],
      isRetry: false,
      signal: new AbortController().signal,
    });
    await s.clock.advance(READY_TTL_MS + 1);
    s.remote.resumeSessions = () => new Promise<string[]>(() => undefined);
    const second = s.task('b-1');
    const pingsBefore = s.pings();
    const answer = await Promise.race([
      s.host.ready([second]),
      new Promise<string>((r) => setTimeout(() => r('stalled'), 500)),
    ]);
    assert.equal(answer, null);
    assert.equal(s.pings(), pingsBefore);
    s.started[0]?.finish();
    await running;
  });

  it('reports an open Resume session again once the run has ended', async () => {
    const s = setup();
    const t = s.task('a-1');
    const running = s.host.run({
      task: t,
      job: {} as HostRunRequest['job'],
      isRetry: false,
      signal: new AbortController().signal,
    });
    await new Promise((r) => setImmediate(r));
    s.started[0]?.finish();
    await running;
    s.remote.opts.sessions = ['tk_a'];
    await s.clock.advance(READY_TTL_MS + 1);
    const second = s.task('b-1');
    assert.equal(await s.host.ready([second]), RESUME_REASON);
    assert.equal(s.notes(second).length, 1);
  });
});

describe('BartlebyHost open Resume session', () => {
  it('waits while a Resume session is open', async () => {
    const s = setup({ sessions: ['tk_a'] });
    const t = s.task('a-1');
    assert.equal(await s.host.ready([t]), RESUME_REASON);
    assert.equal(RESUME_REASON, 'Mike has a Bartleby Resume session open.');
    assert.equal(WAITING_NOTE, 'Waiting for Bartleby');
    assert.equal(s.notes(t).length, 1);
    assert.equal(await s.host.reachable(), true);
  });

  it('hands the task to Mike with the Resume note after 24 hours', async () => {
    const s = setup({ sessions: ['tk_a'] });
    const t = s.task('a-1');
    await s.host.ready([t]);
    await s.clock.advance(WAIT_LIMIT_MS + MINUTE);
    await s.host.ready([t]);
    const row = s.store.tasks.get(t.handle);
    assert.equal(row.status, 'needs feedback');
    assert.ok(row.notes.includes(RESUME_WAIT_EXPIRED_NOTE));
    assert.ok(!row.notes.includes(WAIT_EXPIRED_NOTE));
  });

  it('is ready again once the session closed and clears the waiting markers', async () => {
    const s = setup({ sessions: ['tk_a'] });
    const t = s.task('a-1');
    await s.host.ready([t]);
    assert.notEqual(s.marker(t), null);
    s.remote.opts.sessions = [];
    await s.clock.advance(READY_TTL_MS + 1);
    assert.equal(await s.host.ready([t]), null);
    assert.equal(s.marker(t), null);
  });

  it('stays not ready when the session check fails, and never calls it ready', async () => {
    const s = setup();
    s.remote.failures.set('resumeSessions', new BartlebyRunnerError('sessions', 1, 'bad'));
    const t = s.task('a-1');
    const reason = await s.host.ready([t]);
    assert.ok(reason?.startsWith('Friday could not check Bartleby for an open Resume session: '));
    assert.equal(await s.host.reachable(), true);
    assert.equal(s.notes(t).length, 1);
    assert.ok(s.logs.some((l) => l.includes('could not check Bartleby for an open Resume session')));
  });

  it('treats an unreachable session check as Bartleby not answering', async () => {
    const s = setup();
    s.remote.failures.set('resumeSessions', down());
    assert.equal(await s.host.ready([s.task('a-1')]), UNREACHABLE_REASON);
    assert.equal(await s.host.reachable(), false);
  });
});

describe('BartlebyHost single slot', () => {
  it('starts the second run only after the first one ended', async () => {
    const s = setup();
    const a = s.task('a-1');
    const b = s.task('b-1');
    const req = (task: TaskRecord): HostRunRequest => ({
      task,
      job: {} as HostRunRequest['job'],
      isRetry: false,
      signal: new AbortController().signal,
    });
    const first = s.host.run(req(a));
    const second = s.host.run(req(b));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(s.started.length, 1);
    assert.deepEqual(s.host.activeHandles(), [a.handle]);
    s.started[0]?.finish();
    await first;
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(s.started.length, 2);
    assert.deepEqual(s.host.activeHandles(), [b.handle]);
    s.started[1]?.finish();
    await second;
    assert.deepEqual(s.host.activeHandles(), []);
  });

  it('never starts a queued run that was stopped while it waited', async () => {
    const s = setup();
    const a = s.task('a-1');
    const b = s.task('b-1');
    const job = {} as HostRunRequest['job'];
    const first = s.host.run({ task: a, job, isRetry: false, signal: new AbortController().signal });
    const ctrl = new AbortController();
    const second = s.host.run({ task: b, job, isRetry: false, signal: ctrl.signal });
    await new Promise((r) => setTimeout(r, 20));
    ctrl.abort('stop');
    await assert.rejects(second, /stopped while it waited/);
    s.started[0]?.finish();
    await first;
    assert.equal(s.started.length, 1);
    assert.deepEqual(s.host.activeHandles(), []);
  });

  it('frees the slot when the launcher throws', async () => {
    const s = setup();
    const a = s.task('a-1');
    const job = {} as HostRunRequest['job'];
    const bad = new BartlebyHost({
      launcher: { run: () => Promise.reject(new Error('boom')) } as unknown as BartlebyRunLauncher,
      remote: s.remote,
      store: s.store,
      clock: s.clock,
      log: createLogger({ name: 'test', sink: () => undefined }),
    });
    await assert.rejects(bad.run({ task: a, job, isRetry: false, signal: new AbortController().signal }), /boom/);
    assert.deepEqual(bad.activeHandles(), []);
    const again = bad.run({ task: a, job, isRetry: false, signal: new AbortController().signal });
    await assert.rejects(again, /boom/);
  });
});
