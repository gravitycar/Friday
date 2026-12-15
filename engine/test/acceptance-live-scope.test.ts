import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { MethodName } from '../src/api/contract.js';
import { DEFAULT_ENGINE_SETTINGS } from '../src/settings/engine-settings.js';
import {
  ARM_SCHEDULE,
  armJob,
  assertNoPendingRestore,
  describeStatus,
  disarmAll,
  pendingRestorePath,
  restoreScope,
  scopeToTestProject,
  type LiveDeps,
} from '../scripts/acceptance/live-scope.js';
import { UsageError } from '../scripts/acceptance/session.js';
import { makeSession } from './support/acceptance.js';
import { main } from '../scripts/acceptance/cli.js';
import { restoreRoot, tempRoot } from './support/temp-root.js';

afterEach(() => restoreRoot());

interface Rig {
  deps: LiveDeps;
  file: string;
  calls: { method: string; params: unknown }[];
  restarts: number;
  saves: number;
  jobs: Record<string, { enabled: boolean; mode: string; schedule: string }>;
}

function makeRig(original: string | null = `${JSON.stringify(DEFAULT_ENGINE_SETTINGS, null, 4)}\n`): Rig {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-acc-scope-'));
  const file = path.join(dir, 'settings.json');
  if (original !== null) fs.writeFileSync(file, original);
  const rig: Rig = {
    file,
    calls: [],
    restarts: 0,
    saves: 0,
    jobs: {
      reviews: { enabled: false, mode: 'dry-run', schedule: '*/30 7-17 * * 1-5' },
      rebases: { enabled: true, mode: 'live', schedule: '0 8 * * 1-5' },
    },
    deps: undefined as unknown as LiveDeps,
  };
  rig.deps = {
    call: ((method: MethodName, params: unknown) => {
      rig.calls.push({ method, params });
      if (method === 'jobs.list') {
        return Promise.resolve({
          jobs: Object.entries(rig.jobs).map(([key, settings]) => ({ key, settings })),
        });
      }
      if (method === 'jobs.setField') {
        const p = params as { job: string; field: string; value: unknown };
        const j = rig.jobs[p.job] as Record<string, unknown>;
        j[p.field] = p.value;
      }
      return Promise.resolve({});
    }) as unknown as LiveDeps['call'],
    restartEngine: () => {
      rig.restarts += 1;
      return Promise.resolve();
    },
    sleep: () => Promise.resolve(),
    settingsFile: file,
    save: () => {
      rig.saves += 1;
      return Promise.resolve();
    },
  };
  return rig;
}

const setFields = (rig: Rig, job: string): [string, unknown][] =>
  rig.calls
    .filter((c) => c.method === 'jobs.setField' && (c.params as { job: string }).job === job)
    .map((c) => [(c.params as { field: string }).field, (c.params as { value: unknown }).value]);

describe('pending restore file', () => {
  it('refuses a second scope while a restore is pending, even from a new session', async () => {
    const rig = makeRig();
    await scopeToTestProject(makeSession(), rig.deps);
    await assert.rejects(scopeToTestProject(makeSession(), rig.deps), /restore is pending/);
    await assert.rejects(assertNoPendingRestore(pendingRestorePath(rig.file)), UsageError);
  });

  it('restores the true originals from a new session and then clears the file', async () => {
    const rig = makeRig();
    const original = fs.readFileSync(rig.file, 'utf8');
    await scopeToTestProject(makeSession(), rig.deps);
    await armJob(makeSession(), 'reviews', rig.deps);
    const later = makeSession();
    await disarmAll(later, rig.deps);
    assert.deepEqual(rig.jobs['reviews'], { enabled: false, mode: 'dry-run', schedule: '*/30 7-17 * * 1-5' });
    assert.equal(await restoreScope(later, rig.deps), true);
    assert.equal(fs.readFileSync(rig.file, 'utf8'), original);
    assert.equal(fs.existsSync(pendingRestorePath(rig.file)), false);
    await assertNoPendingRestore(pendingRestorePath(rig.file));
  });

  it('says nothing was restored when nothing is pending', async () => {
    const rig = makeRig();
    assert.equal(await restoreScope(makeSession(), rig.deps), false);
  });

  it('waits for an idle engine before restarting it', async () => {
    const rig = makeRig();
    await scopeToTestProject(makeSession(), rig.deps);
    rig.deps.assertIdle = () => Promise.reject(new Error('wait for agents'));
    const restarts = rig.restarts;
    await assert.rejects(restoreScope(makeSession(), rig.deps), /wait for agents/);
    assert.equal(rig.restarts, restarts);
  });
});

describe('pending restore file contents', () => {
  const pendingOf = (rig: Rig): { settings: { original: string | null } | null; jobs: Record<string, unknown> } =>
    JSON.parse(fs.readFileSync(pendingRestorePath(rig.file), 'utf8')) as ReturnType<typeof pendingOf>;

  it('is written by scope, extended by arm and shrunk by disarm', async () => {
    const rig = makeRig();
    const original = fs.readFileSync(rig.file, 'utf8');
    const s = makeSession();
    await scopeToTestProject(s, rig.deps);
    assert.equal(pendingOf(rig).settings?.original, original);
    assert.deepEqual(pendingOf(rig).jobs, {});
    await armJob(s, 'reviews', rig.deps);
    assert.deepEqual(pendingOf(rig).jobs['reviews'], {
      enabled: false,
      mode: 'dry-run',
      schedule: '*/30 7-17 * * 1-5',
    });
    await armJob(makeSession(), 'rebases', rig.deps);
    assert.deepEqual(Object.keys(pendingOf(rig).jobs).sort(), ['rebases', 'reviews']);
    await disarmAll(makeSession(), rig.deps);
    assert.deepEqual(pendingOf(rig).jobs, {});
    assert.equal(pendingOf(rig).settings?.original, original);
  });

  it('arm from a new session keeps the true originals recorded earlier', async () => {
    const rig = makeRig();
    await scopeToTestProject(makeSession(), rig.deps);
    await armJob(makeSession(), 'reviews', rig.deps);
    await armJob(makeSession(), 'reviews', rig.deps);
    assert.deepEqual(pendingOf(rig).jobs['reviews'], {
      enabled: false,
      mode: 'dry-run',
      schedule: '*/30 7-17 * * 1-5',
    });
  });

  it('waits for an idle engine before scoping', async () => {
    const rig = makeRig();
    const original = fs.readFileSync(rig.file, 'utf8');
    rig.deps.assertIdle = () => Promise.reject(new Error('wait for agents'));
    await assert.rejects(scopeToTestProject(makeSession(), rig.deps), /wait for agents/);
    assert.equal(rig.restarts, 0);
    assert.equal(fs.readFileSync(rig.file, 'utf8'), original);
    assert.equal(fs.existsSync(pendingRestorePath(rig.file)), false);
  });

  describe('when the file is corrupt', () => {
    const corrupt = ['{not json', 'null', '[]', '{"settings":null,"jobs":null}', ''];
    for (const text of corrupt) {
      it(`refuses scope, arm, disarm and restore and leaves ${JSON.stringify(text)} alone`, async () => {
        const rig = makeRig();
        fs.mkdirSync(path.dirname(pendingRestorePath(rig.file)), { recursive: true });
        fs.writeFileSync(pendingRestorePath(rig.file), text);
        const settings = fs.readFileSync(rig.file, 'utf8');
        const clear = /pending restore file .* is not readable; fix or remove it by hand/;
        await assert.rejects(scopeToTestProject(makeSession(), rig.deps), clear);
        await assert.rejects(armJob(makeSession(), 'reviews', rig.deps), clear);
        await assert.rejects(restoreScope(makeSession(), rig.deps), clear);
        await assert.rejects(assertNoPendingRestore(pendingRestorePath(rig.file)), clear);
        assert.equal(fs.readFileSync(pendingRestorePath(rig.file), 'utf8'), text);
        assert.equal(fs.readFileSync(rig.file, 'utf8'), settings);
        assert.equal(rig.restarts, 0);
        assert.equal(
          rig.calls.some((c) => c.method === 'jobs.setField'),
          false,
        );
      });
    }
  });
});

describe('command line refusals while a restore is pending', () => {
  const run = async (args: string[]): Promise<{ code: number; err: string }> => {
    let err = '';
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk: string | Uint8Array): boolean => {
      err += String(chunk);
      return true;
    };
    try {
      return { code: await main(args), err };
    } finally {
      process.stderr.write = write;
    }
  };

  const plant = (text: string): string => {
    tempRoot();
    const file = pendingRestorePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };

  it('refuses probe setup and report while a restore is pending', async () => {
    const file = plant(JSON.stringify({ settings: { original: null }, jobs: {} }));
    for (const args of [['probe', 'setup'], ['report']]) {
      const r = await run(args);
      assert.equal(r.code, 2);
      assert.match(r.err, /restore is pending/);
    }
    assert.equal(fs.existsSync(file), true);
  });

  it('refuses report with a corrupt file and leaves it as it is', async () => {
    const file = plant('{broken');
    const r = await run(['report']);
    assert.equal(r.code, 2);
    assert.match(r.err, /is not readable; fix or remove it by hand/);
    assert.equal(fs.readFileSync(file, 'utf8'), '{broken');
  });
});

describe('live scope', () => {
  it('limits the repos to the test project, records the original and restarts the engine', async () => {
    const rig = makeRig();
    const original = fs.readFileSync(rig.file, 'utf8');
    const s = makeSession();
    await scopeToTestProject(s, rig.deps);
    const written = JSON.parse(fs.readFileSync(rig.file, 'utf8')) as { repos: { project: string }[] };
    assert.deepEqual(
      written.repos.map((r) => r.project),
      ['mike.andersen/friday-tests'],
    );
    assert.equal(s.restore?.settings?.original, original);
    assert.equal(rig.restarts, 1);
    assert.ok(rig.calls.some((c) => c.method === 'engine.status'));
    assert.equal(fs.statSync(rig.file).mode & 0o777, 0o600);
  });

  it('writes the original settings back byte for byte on restore', async () => {
    const rig = makeRig();
    const original = fs.readFileSync(rig.file, 'utf8');
    const s = makeSession();
    await scopeToTestProject(s, rig.deps);
    await restoreScope(s, rig.deps);
    assert.equal(fs.readFileSync(rig.file, 'utf8'), original);
    assert.equal(s.restore?.settings, null);
    assert.equal(rig.restarts, 2);
  });

  it('removes a settings file that did not exist before the scope', async () => {
    const rig = makeRig(null);
    const s = makeSession();
    await scopeToTestProject(s, rig.deps);
    assert.ok(fs.existsSync(rig.file));
    await restoreScope(s, rig.deps);
    assert.ok(!fs.existsSync(rig.file));
  });

  it('refuses to scope twice', async () => {
    const rig = makeRig();
    const s = makeSession();
    await scopeToTestProject(s, rig.deps);
    await assert.rejects(scopeToTestProject(s, rig.deps), UsageError);
  });

  it('refuses when the settings do not list the test project', async () => {
    const without = { ...DEFAULT_ENGINE_SETTINGS, repos: DEFAULT_ENGINE_SETTINGS.repos.slice(0, 2) };
    const rig = makeRig(`${JSON.stringify(without)}\n`);
    await assert.rejects(scopeToTestProject(makeSession(), rig.deps), UsageError);
  });

  it('does nothing on restore when nothing was scoped', async () => {
    const rig = makeRig();
    await restoreScope(makeSession(), rig.deps);
    assert.equal(rig.restarts, 0);
  });

  it('refuses to restore while a job is still armed', async () => {
    const rig = makeRig();
    const s = makeSession();
    await scopeToTestProject(s, rig.deps);
    await armJob(s, 'reviews', rig.deps);
    await assert.rejects(
      restoreScope(s, rig.deps),
      (e: unknown) => e instanceof UsageError && /reviews/.test(e.message),
    );
  });

  it('fails when the engine never answers after the restart', async () => {
    const rig = makeRig();
    const s = makeSession();
    rig.deps.call = () => Promise.reject(new Error('socket closed'));
    await assert.rejects(scopeToTestProject(s, rig.deps), /did not answer/);
  });
});

describe('live arm and disarm', () => {
  it('throws without the scope', async () => {
    const rig = makeRig();
    await assert.rejects(
      armJob(makeSession(), 'reviews', rig.deps),
      (e: unknown) => e instanceof UsageError && /live scope/.test(e.message),
    );
  });

  it('throws when the settings were scoped by hand but no record exists', async () => {
    const rig = makeRig();
    const s = makeSession();
    await scopeToTestProject(s, rig.deps);
    s.restore = null;
    fs.rmSync(pendingRestorePath(rig.file));
    await assert.rejects(armJob(s, 'reviews', rig.deps), UsageError);
  });

  it('throws when the settings file lists more than the test project', async () => {
    const rig = makeRig();
    const s = makeSession({ restore: { settings: { original: null }, jobs: {} } });
    await assert.rejects(armJob(s, 'reviews', rig.deps), UsageError);
  });

  it('refuses a job that cannot be armed', async () => {
    const rig = makeRig();
    const s = makeSession();
    await scopeToTestProject(s, rig.deps);
    await assert.rejects(armJob(s, 'ad-hoc', rig.deps), UsageError);
  });

  it('records enabled, mode and schedule exactly, sets live and arms every five minutes', async () => {
    const rig = makeRig();
    const s = makeSession();
    await scopeToTestProject(s, rig.deps);
    await armJob(s, 'reviews', rig.deps, () => new Date('2026-12-15T10:00:00Z'));
    assert.deepEqual(s.restore?.jobs['reviews'], { enabled: false, mode: 'dry-run', schedule: '*/30 7-17 * * 1-5' });
    assert.deepEqual(setFields(rig, 'reviews'), [
      ['enabled', true],
      ['mode', 'live'],
      ['schedule', ARM_SCHEDULE],
    ]);
    assert.equal(s.armedAt, '2026-12-15T10:00:00.000Z');
  });

  it('keeps the first arm time and the first recorded values when armed again', async () => {
    const rig = makeRig();
    const s = makeSession();
    await scopeToTestProject(s, rig.deps);
    await armJob(s, 'reviews', rig.deps, () => new Date('2026-12-15T10:00:00Z'));
    await armJob(s, 'reviews', rig.deps, () => new Date('2026-12-15T11:00:00Z'));
    assert.equal(s.armedAt, '2026-12-15T10:00:00.000Z');
    assert.equal(s.restore?.jobs['reviews']?.mode, 'dry-run');
    assert.equal(s.restore?.jobs['reviews']?.schedule, '*/30 7-17 * * 1-5');
  });

  it('pauses the engine and restores enabled, mode and schedule exactly on disarm', async () => {
    const rig = makeRig();
    const s = makeSession();
    await scopeToTestProject(s, rig.deps);
    await armJob(s, 'reviews', rig.deps);
    await armJob(s, 'rebases', rig.deps);
    assert.equal(rig.jobs['rebases']?.schedule, ARM_SCHEDULE);
    await disarmAll(s, rig.deps);
    assert.equal(rig.calls.filter((c) => c.method === 'engine.pause').length, 1);
    assert.deepEqual(rig.jobs['reviews'], { enabled: false, mode: 'dry-run', schedule: '*/30 7-17 * * 1-5' });
    assert.deepEqual(rig.jobs['rebases'], { enabled: true, mode: 'live', schedule: '0 8 * * 1-5' });
    assert.deepEqual(s.restore?.jobs, {});
  });

  it('pauses even when nothing was recorded', async () => {
    const rig = makeRig();
    await disarmAll(makeSession(), rig.deps);
    assert.equal(rig.calls[0]?.method, 'engine.pause');
  });

  it('keeps a job in the record when its restore call fails', async () => {
    const rig = makeRig();
    const s = makeSession();
    await scopeToTestProject(s, rig.deps);
    await armJob(s, 'reviews', rig.deps);
    const inner = rig.deps.call;
    rig.deps.call = (m: MethodName, p: unknown) =>
      m === 'jobs.setField' ? Promise.reject(new Error('engine down')) : inner(m as never, p as never);
    await assert.rejects(disarmAll(s, rig.deps));
    assert.ok(s.restore?.jobs['reviews']);
  });

  it('describes what is still changed', async () => {
    const rig = makeRig();
    const s = makeSession();
    assert.deepEqual(describeStatus(s), ['Nothing is changed.']);
    await scopeToTestProject(s, rig.deps);
    await armJob(s, 'reviews', rig.deps);
    const text = describeStatus(s).join('\n');
    assert.match(text, /test project/);
    assert.match(text, /reviews is armed \(was dry-run/);
    await disarmAll(s, rig.deps);
    await restoreScope(s, rig.deps);
    assert.deepEqual(describeStatus(s), ['Nothing is changed.']);
  });
});
