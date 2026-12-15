import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createLogger } from '../src/log.js';
import { mergeArgs } from '../src/runs/orphan-ps.js';
import { carriesTag, endLeftoverAgents, parsePs, type OrphanDeps, type OrphanRun } from '../src/queue/orphans.js';

const KEY = 'tk_abc-20261215120000-abcd';

interface FakeProc {
  pid: number;
  pgid: number;
  command: string;
  ignoresTerm?: boolean;
  ignoresKill?: boolean;
}

function world(procs: FakeProc[]) {
  const alive = new Map(procs.map((p) => [p.pid, p]));
  const sent: [number, string][] = [];
  let clock = 0;
  const deps: OrphanDeps = {
    list: () => Promise.resolve([...alive.values()].map(({ pid, pgid, command }) => ({ pid, pgid, command }))),
    kill: (target, signal) => {
      sent.push([target, signal]);
      const hit = [...alive.values()].filter((p) => (target < 0 ? p.pgid === -target : p.pid === target));
      for (const p of hit) {
        if (signal === 'SIGTERM' && p.ignoresTerm) continue;
        if (p.ignoresKill) continue;
        alive.delete(p.pid);
      }
    },
    sleep: (ms) => {
      clock += ms;
      return Promise.resolve();
    },
  };
  return { deps, sent, alive, elapsed: () => clock };
}

function logs() {
  const lines: Record<string, unknown>[] = [];
  const log = createLogger({ name: 'test', sink: (l) => lines.push(JSON.parse(l) as Record<string, unknown>) });
  return { log, lines, msgs: () => lines.map((l) => l['msg']) };
}

const run = (over: Partial<OrphanRun> = {}): OrphanRun => ({ task: 'tk_abc', run: 1, runKey: KEY, pid: 100, ...over });
const tagged = (key = KEY): string => `/bin/sh claude -p HOME=/x FRIDAY_RUN=${key} PATH=/usr/bin`;

describe('carriesTag', () => {
  it('matches only the whole token', () => {
    assert.equal(carriesTag(`cmd A=1 FRIDAY_RUN=${KEY} B=2`, KEY), true);
    assert.equal(carriesTag(`FRIDAY_RUN=${KEY}`, KEY), true);
    assert.equal(carriesTag(`cmd FRIDAY_RUN=${KEY}`, KEY), true);
    assert.equal(carriesTag(`cmd FRIDAY_RUN=${KEY}-more`, KEY), false);
    assert.equal(carriesTag(`cmd FRIDAY_RUN=${KEY}`, KEY.slice(0, -1)), false);
    assert.equal(carriesTag(`cmd X_FRIDAY_RUN=${KEY}`, KEY), false);
    assert.equal(carriesTag(`cmd FRIDAY_RUN=${KEY}x FRIDAY_RUN=${KEY}`, KEY), true);
  });
});

describe('carriesTag with the command line split off', () => {
  it('ignores the token when it sits in the arguments and accepts it in the environment', () => {
    const args = `/bin/zsh -c FRIDAY_RUN=${KEY} node x.js`;
    assert.equal(carriesTag(`${args} HOME=/x`, KEY, args.length), false);
    assert.equal(carriesTag(`${args} HOME=/x FRIDAY_RUN=${KEY} PATH=/bin`, KEY, args.length), true);
  });
});

describe('mergeArgs', () => {
  it('takes the plain command line as the arguments and treats an unknown or changed one as all arguments', () => {
    const withEnv = [
      { pid: 1, pgid: 1, command: 'sh -c x ENV=1' },
      { pid: 2, pgid: 2, command: 'gone A=1' },
      { pid: 3, pgid: 3, command: 'changed A=1' },
    ];
    const plain = [
      { pid: 1, pgid: 1, command: 'sh -c x' },
      { pid: 3, pgid: 3, command: 'other' },
    ];
    assert.deepEqual(
      mergeArgs(withEnv, plain).map((p) => p.args),
      ['sh -c x', 'gone A=1', 'changed A=1'],
    );
  });
});

describe('parsePs', () => {
  it('reads pid, pgid and the command', () => {
    assert.deepEqual(parsePs('  12   12 /bin/sh a b\n 7 3 x\nbad line\n'), [
      { pid: 12, pgid: 12, command: '/bin/sh a b' },
      { pid: 7, pgid: 3, command: 'x' },
    ]);
  });
});

describe('endLeftoverAgents', () => {
  it('ends a tagged group with SIGTERM and spares an untagged bystander', async () => {
    const w = world([
      { pid: 100, pgid: 100, command: tagged() },
      { pid: 101, pgid: 100, command: '/bin/sleep 1000' },
      { pid: 500, pgid: 500, command: '/bin/sleep 5' },
    ]);
    const l = logs();
    const result = await endLeftoverAgents(run(), w.deps, l.log);
    assert.deepEqual(result, { ended: [100, 101], survivors: [], signal: 'SIGTERM' });
    assert.deepEqual(w.sent, [
      [-100, 'SIGTERM'],
      [100, 'SIGTERM'],
    ]);
    assert.ok(w.alive.has(500));
    assert.deepEqual(l.msgs(), ['ended a leftover agent of an interrupted run']);
    assert.equal(l.lines[0]?.['signal'], 'SIGTERM');
  });

  it('sends SIGKILL after the grace when the group ignores SIGTERM', async () => {
    const w = world([
      { pid: 100, pgid: 100, command: tagged(), ignoresTerm: true },
      { pid: 101, pgid: 100, command: 'child', ignoresTerm: true },
    ]);
    const l = logs();
    const result = await endLeftoverAgents(run(), w.deps, l.log);
    assert.equal(result.signal, 'SIGKILL');
    assert.deepEqual(result.survivors, []);
    assert.ok(w.elapsed() >= 5000);
    assert.deepEqual(
      w.sent.filter(([, s]) => s === 'SIGKILL'),
      [
        [-100, 'SIGKILL'],
        [100, 'SIGKILL'],
      ],
    );
    assert.equal(w.alive.size, 0);
  });

  it('sends nothing to a reused pid and logs a warning', async () => {
    const w = world([{ pid: 100, pgid: 100, command: '/usr/bin/vim notes.txt' }]);
    const l = logs();
    const result = await endLeftoverAgents(run(), w.deps, l.log);
    assert.deepEqual(result, { ended: [], survivors: [], signal: null });
    assert.deepEqual(w.sent, []);
    assert.deepEqual(l.msgs(), ['the recorded agent pid now belongs to another process; not signalled']);
    assert.equal(l.lines[0]?.['pid'], 100);
  });

  it('does not signal the group of a reused pid even when a tagged process sits elsewhere', async () => {
    const w = world([
      { pid: 100, pgid: 100, command: '/usr/bin/vim' },
      { pid: 101, pgid: 100, command: '/bin/cat' },
      { pid: 300, pgid: 300, command: tagged() },
    ]);
    const result = await endLeftoverAgents(run(), w.deps, logs().log);
    assert.deepEqual(result.ended, [300]);
    assert.deepEqual(w.sent, [[300, 'SIGTERM']]);
    assert.ok(w.alive.has(100) && w.alive.has(101));
  });

  it('signals a tagged process outside the recorded group by pid', async () => {
    const w = world([
      { pid: 100, pgid: 100, command: tagged() },
      { pid: 300, pgid: 300, command: tagged() },
    ]);
    const result = await endLeftoverAgents(run(), w.deps, logs().log);
    assert.deepEqual(result.ended, [100, 300]);
    assert.deepEqual(w.sent, [
      [-100, 'SIGTERM'],
      [100, 'SIGTERM'],
      [300, 'SIGTERM'],
    ]);
  });

  it('finds a tagged process by tag alone when no pid was recorded', async () => {
    const w = world([{ pid: 321, pgid: 321, command: tagged() }]);
    const result = await endLeftoverAgents(run({ pid: null }), w.deps, logs().log);
    assert.deepEqual(result.ended, [321]);
    assert.deepEqual(w.sent, [[321, 'SIGTERM']]);
  });

  it('never signals a process tagged with another run, including a longer key that starts with this one', async () => {
    const w = world([
      { pid: 100, pgid: 100, command: tagged(`${KEY}9`) },
      { pid: 200, pgid: 200, command: tagged('tk_other-20261215120000-ffff') },
      { pid: 201, pgid: 201, command: tagged(KEY.slice(0, -2)) },
    ]);
    const l = logs();
    const result = await endLeftoverAgents(run(), w.deps, l.log);
    assert.deepEqual(result, { ended: [], survivors: [], signal: null });
    assert.deepEqual(w.sent, []);
    assert.deepEqual(l.msgs(), ['the recorded agent pid now belongs to another process; not signalled']);
  });

  it('reports a survivor as an error', async () => {
    const w = world([{ pid: 100, pgid: 100, command: tagged(), ignoresTerm: true, ignoresKill: true }]);
    const l = logs();
    const result = await endLeftoverAgents(run(), w.deps, l.log);
    assert.deepEqual(result.survivors, [100]);
    assert.deepEqual(l.msgs(), ['a leftover agent did not end']);
    assert.equal(l.lines[0]?.['level'], 'error');
  });

  it('does nothing when nothing is left', async () => {
    const w = world([]);
    const l = logs();
    assert.deepEqual(await endLeftoverAgents(run(), w.deps, l.log), { ended: [], survivors: [], signal: null });
    assert.deepEqual(w.sent, []);
    assert.deepEqual(l.msgs(), []);
  });
});
