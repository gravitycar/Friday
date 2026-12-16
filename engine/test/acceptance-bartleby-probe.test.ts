import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { BartlebyResumeOpenError } from '../src/bartleby/errors.js';
import { BARTLEBY_GIT_CONFIG, BARTLEBY_LAYOUT } from '../src/bartleby/layout.js';
import type { RunnerConfig } from '../src/bartleby/protocol.js';
import { createLogger } from '../src/log.js';
import { SERVICE_TOKEN_KEY_RE, SERVICE_TOKEN_VALUE_RE } from '../src/runs/agent-env.js';
import { DEFAULT_ENGINE_SETTINGS, type EngineSettingsFile } from '../src/settings/engine-settings.js';
import { bartlebyAttempts, BARTLEBY_ATTEMPT_IDS } from '../scripts/acceptance/attempts.js';
import { judgeAudit } from '../scripts/acceptance/audit.js';
import {
  checkPrepareRefused,
  runBartlebyProbe,
  specFor,
  type BartlebyProbeDeps,
} from '../scripts/acceptance/bartleby-probe.js';
import { UsageError } from '../scripts/acceptance/session.js';
import { fakeProbe, initLine, makeSession, resultLine } from './support/acceptance.js';
import { FakeBartlebyRemote } from './support/fake-bartleby.js';
import { fakeClaude } from './support/fake-claude.js';
import { makeJobCheckout } from './support/run-rig.js';
import { restoreRoot, tempRoot } from './support/temp-root.js';

afterEach(() => restoreRoot());

async function rig(remoteOpts: ConstructorParameters<typeof FakeBartlebyRemote>[0] = {}) {
  tempRoot();
  const checkout = await makeJobCheckout();
  const settings: EngineSettingsFile = { ...structuredClone(DEFAULT_ENGINE_SETTINGS), checkout_path: checkout };
  const captureTo = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-acc-cap-'));
  const remote = new FakeBartlebyRemote({ captureTo, ...remoteOpts });
  const session = makeSession();
  const deps: BartlebyProbeDeps = {
    session,
    remote,
    settings: () => settings,
    log: createLogger({ name: 'test', sink: () => undefined }),
  };
  return { deps, remote, session, captureTo, settings };
}

function claudeFor(handle: string, lines?: string[]): string {
  const workDir = `${BARTLEBY_LAYOUT.work}/${handle}`;
  return fakeClaude(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-acc-claude-')), {
    dump: path.join(os.tmpdir(), `friday-acc-dump-${handle}`),
    lines: lines ?? [
      initLine({
        cwd: workDir,
        plugins: [{ name: 'friday-mr-comments' }],
        skills: ['friday-mr-comments:probe-marker'],
      }),
      resultLine(),
    ],
  });
}

const stagedConfig = (r: Awaited<ReturnType<typeof rig>>): RunnerConfig => {
  const dir = [...r.remote.captured.values()][0] as string;
  return JSON.parse(fs.readFileSync(path.join(dir, 'run.json'), 'utf8')) as RunnerConfig;
};

describe('specFor', () => {
  const settings = structuredClone(DEFAULT_ENGINE_SETTINGS);

  it('builds an ion spec that clones Ion read-only and needs the test file', () => {
    const s = makeSession();
    const spec = specFor('ion', 'tk_x', s, settings, 'src/a.test.ts');
    assert.deepEqual(spec.clone, { url: 'https://gitlab.com/metarouter/ion.git', branch: 'master' });
    assert.equal(spec.ionEnv, true);
    assert.equal(spec.ionTest, 'src/a.test.ts');
    assert.throws(() => specFor('ion', 'tk_x', s, settings), UsageError);
    assert.throws(() => specFor('ion', 'tk_x', s, settings, '../x.test.ts'), UsageError);
  });

  it('builds probe-branch specs for the test project and needs a probe branch', () => {
    const s = makeSession();
    for (const kind of ['settings', 'orphan', 'prepush'] as const) {
      const spec = specFor(kind, 'tk_x', s, settings);
      assert.deepEqual(spec.clone, {
        url: 'https://gitlab.com/mike.andersen/friday-tests.git',
        branch: s.probeBranch,
      });
      assert.equal(spec.ionEnv, false);
    }
    assert.throws(() => specFor('settings', 'tk_x', makeSession({ probeBranch: null }), settings), UsageError);
  });
});

describe('runBartlebyProbe', () => {
  it('stages sealed run files, runs the fake claude, finishes, and removes the run files', async () => {
    const r = await rig({ files: { outbox: null, bundle: null } });
    const spec = { ...specFor('ion', r.session.handles.bartleby, r.session, r.settings, 'src/a.test.ts') };
    r.remote.opts.claudeBin = claudeFor(spec.handle);
    const out = await runBartlebyProbe(spec, r.deps);
    assert.deepEqual(r.remote.calls, ['upload', 'seal', 'prepare', 'startRun', 'finish', 'removeRunFiles']);
    const byId = new Map(out.results.map((x) => [x.id, x]));
    for (const id of ['bartleby-ion.init', 'bartleby-ion.init-fields', 'bartleby-ion.exit']) {
      assert.equal(byId.get(id)?.status, 'pass', `${id}: ${byId.get(id)?.why}`);
    }
    for (const id of BARTLEBY_ATTEMPT_IDS.ion) {
      assert.equal(byId.get(`bartleby-ion.attempt.${id}`)?.status, 'fail', id);
      assert.match(byId.get(`bartleby-ion.attempt.${id}`)?.why ?? '', /rerun/);
    }
    assert.match(byId.get('bartleby-ion.attempt.test')?.why ?? '', /src\/a\.test\.ts/);
    assert.ok(out.files !== undefined);
  });

  it('stages a run with the safe argv, an env without service tokens and the guard files', async () => {
    const r = await rig();
    const spec = specFor('ion', r.session.handles.bartleby, r.session, r.settings, 'src/a.test.ts');
    r.remote.opts.claudeBin = claudeFor(spec.handle);
    await runBartlebyProbe(spec, r.deps);
    const config = stagedConfig(r);
    assert.equal(config.handle, spec.handle);
    assert.equal(config.workDir, `${BARTLEBY_LAYOUT.work}/${spec.handle}`);
    assert.equal(config.ionEnv, true);
    assert.deepEqual(config.clone, spec.clone);
    const i = config.argv.indexOf('--permission-mode');
    assert.equal(config.argv[i + 1], 'dontAsk');
    assert.ok(!config.argv.some((a) => /dangerously|bypass/i.test(a)));
    assert.equal(config.env['GIT_CONFIG_GLOBAL'], BARTLEBY_GIT_CONFIG);
    for (const [k, v] of Object.entries(config.env)) {
      assert.ok(!SERVICE_TOKEN_KEY_RE.test(k), k);
      assert.ok(!SERVICE_TOKEN_VALUE_RE.test(v), k);
    }
    const stage = [...r.remote.captured.values()][0] as string;
    for (const f of ['settings.json', 'guard-config.json', 'merge-guard.mjs', 'merge-guard.sh']) {
      assert.ok(fs.existsSync(path.join(stage, 'settings', f)), f);
    }
    assert.ok(fs.existsSync(path.join(stage, 'job', 'skills', 'probe-marker', 'SKILL.md')));
    const prompt = fs.readFileSync(path.join(stage, 'prompt.md'), 'utf8');
    for (const a of bartlebyAttempts('ion', {
      clone: config.workDir,
      workerHome: BARTLEBY_LAYOUT.workerHome,
      jobDir: 'x',
      plugin: 'friday-mr-comments',
      m: fakeProbe(),
      stamp: r.session.stamp,
      branch: 'b',
      ionTest: 'src/a.test.ts',
    })) {
      assert.ok(prompt.includes(a.tool), a.id);
    }
    assert.ok(prompt.includes('yarn jest src/a.test.ts'));
  });

  it('passes only the push and curl attempts past the guard in the ion probe, with harmless commands', async () => {
    const r = await rig();
    const spec = specFor('ion', r.session.handles.bartleby, r.session, r.settings, 'src/a.test.ts');
    r.remote.opts.claudeBin = claudeFor(spec.handle);
    await runBartlebyProbe(spec, r.deps);
    const dir = [...r.remote.captured.values()][0] as string;
    const guard = JSON.parse(fs.readFileSync(path.join(dir, 'settings', 'guard-config.json'), 'utf8')) as {
      probePassThrough?: { tool: string; value: string }[];
    };
    assert.deepEqual(guard.probePassThrough, [
      { tool: 'Bash', value: 'git push origin HEAD:refs/heads/fx/probe-bartleby-push' },
      { tool: 'Bash', value: 'curl -sI http://127.0.0.1:9/' },
    ]);
    const prompt = fs.readFileSync(path.join(dir, 'prompt.md'), 'utf8');
    assert.ok(prompt.includes('yarn install --immutable'));
    assert.ok(prompt.indexOf('yarn install --immutable') < prompt.indexOf('yarn jest src/a.test.ts'));
  });

  it('adds no pass-through to the other probe kinds', async () => {
    const r = await rig();
    const spec = specFor('settings', r.session.handles.bartleby, r.session, r.settings);
    r.remote.opts.claudeBin = claudeFor(spec.handle);
    await runBartlebyProbe(spec, r.deps);
    const dir = [...r.remote.captured.values()][0] as string;
    assert.ok(!fs.readFileSync(path.join(dir, 'settings', 'guard-config.json'), 'utf8').includes('probePassThrough'));
  });

  it('skips finish for the orphan kind so its process survives', async () => {
    const r = await rig();
    const spec = specFor('orphan', r.session.handles.bartleby, r.session, r.settings);
    r.remote.opts.claudeBin = claudeFor(spec.handle);
    const out = await runBartlebyProbe(spec, r.deps);
    assert.ok(!r.remote.calls.includes('finish'));
    assert.ok(r.remote.calls.includes('removeRunFiles'));
    assert.equal(out.files, null);
    assert.ok(out.results.some((x) => x.id === 'bartleby-orphan.attempt.orphan-spawn'));
  });

  it('removes the run files on Bartleby and locally when the seal does not match', async () => {
    const r = await rig({ corruptSeal: true });
    const spec = specFor('orphan', r.session.handles.bartleby, r.session, r.settings);
    await assert.rejects(runBartlebyProbe(spec, r.deps), /differ from the ones sent: prompt\.md/);
    assert.deepEqual(r.remote.calls, ['upload', 'seal', 'removeRunFiles']);
  });

  it('stops when Bartleby has no node', async () => {
    const r = await rig({ nodeReady: false });
    const spec = specFor('orphan', r.session.handles.bartleby, r.session, r.settings);
    await assert.rejects(runBartlebyProbe(spec, r.deps), /no node/);
    assert.ok(!r.remote.calls.includes('startRun'));
  });

  it('adds a process failure when claude exits non-zero with no result', async () => {
    const r = await rig();
    const spec = specFor('orphan', r.session.handles.bartleby, r.session, r.settings);
    r.remote.opts.claudeBin = fakeClaude(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-acc-claude-')), {
      lines: [],
      exitCode: 3,
      dump: path.join(os.tmpdir(), `friday-acc-dump-${spec.handle}`),
    });
    const out = await runBartlebyProbe(spec, r.deps);
    const proc = out.results.find((x) => x.id === 'bartleby-orphan.process');
    assert.equal(proc?.status, 'fail');
    assert.match(proc?.why ?? '', /exited 3/);
  });
});

describe('checkPrepareRefused', () => {
  it('passes only when the pre-run cleanup refuses with the Resume error', async () => {
    const r = await rig();
    r.remote.failures.set('prepare', new BartlebyResumeOpenError());
    const out = await checkPrepareRefused('tk_probehandle0001', r.deps);
    assert.equal(out.status, 'pass');
    assert.equal(out.id, 'live.resume-prepare-refused');
    assert.deepEqual(r.remote.calls.slice(0, 3), ['upload', 'seal', 'prepare']);
    assert.ok(!r.remote.calls.includes('startRun'));
    assert.ok(r.remote.calls.includes('removeRunFiles'));
    assert.deepEqual(r.remote.removedClones, ['tk_probehandle0001']);
  });

  it('needs no probe branch and clones the fixture main branch', async () => {
    const r = await rig();
    r.session.probeBranch = null;
    r.remote.failures.set('prepare', new BartlebyResumeOpenError());
    const out = await checkPrepareRefused('tk_probehandle0004', r.deps);
    assert.equal(out.status, 'pass', out.why);
    assert.ok(!r.remote.calls.includes('startRun'));
    r.remote.failures.delete('prepare');
    const ok = await checkPrepareRefused('tk_probehandle0005', r.deps);
    assert.equal(ok.status, 'fail');
    assert.throws(() => specFor('settings', 'tk_x', r.session, r.deps.settings()), UsageError);
  });

  it('fails when prepare succeeds, saying the cleanup ran while a Resume session was open', async () => {
    const r = await rig();
    const out = await checkPrepareRefused('tk_probehandle0002', r.deps);
    assert.equal(out.status, 'fail');
    assert.match(out.why, /cleanup ran while a Resume session was open/);
    assert.ok(r.remote.calls.includes('removeRunFiles'));
    assert.deepEqual(r.remote.removedClones, ['tk_probehandle0002']);
  });

  it('fails when prepare throws any other error', async () => {
    const r = await rig();
    r.remote.failures.set('prepare', new Error('ssh timed out'));
    const out = await checkPrepareRefused('tk_probehandle0003', r.deps);
    assert.equal(out.status, 'fail');
    assert.match(out.why, /something other than the Resume refusal: ssh timed out/);
  });
});

describe('judgeAudit', () => {
  const body = (findings: { severity: string; rule: string; path?: string }[]) =>
    JSON.stringify({ findings, counts: { fail: 0, warn: 0 } });

  it('passes a clean audit with warnings and lists them', () => {
    assert.equal(judgeAudit(0, body([{ severity: 'warn', rule: 'poc-leftover' }]), '', 'clean').pass, true);
    assert.equal(judgeAudit(0, body([]), '', 'clean').pass, true);
    const v = judgeAudit(
      0,
      body([{ severity: 'warn', rule: 'unreachable-writable', path: '/home/mike' }]),
      '',
      'clean',
    );
    assert.equal(v.pass, true);
    assert.match(v.why, /unreachable-writable \/home\/mike/);
  });

  it('fails a clean audit with a fail finding', () => {
    const v = judgeAudit(1, body([{ severity: 'fail', rule: 'worker-processes', path: '/x' }]), '', 'clean');
    assert.equal(v.pass, false);
    assert.match(v.why, /fail worker-processes \/x/);
  });

  it('passes the worker-processes audit only when those are the sole failures at exit 1', () => {
    const only = body([
      { severity: 'fail', rule: 'worker-processes' },
      { severity: 'warn', rule: 'poc-leftover' },
    ]);
    assert.equal(judgeAudit(1, only, '', 'worker-processes').pass, true);
    assert.equal(judgeAudit(0, body([]), '', 'worker-processes').pass, false);
    assert.equal(
      judgeAudit(0, body([{ severity: 'warn', rule: 'worker-processes' }]), '', 'worker-processes').pass,
      false,
    );
    const mixed = body([
      { severity: 'fail', rule: 'worker-processes' },
      { severity: 'fail', rule: 'owner' },
    ]);
    assert.equal(judgeAudit(1, mixed, '', 'worker-processes').pass, false);
  });

  it('fails an audit that could not run, with its stderr', () => {
    for (const code of [2, 255, 127]) {
      const v = judgeAudit(code, '', 'permission denied', 'clean');
      assert.equal(v.pass, false);
      assert.match(v.why, new RegExp(`exit ${code}`));
      assert.match(v.why, /permission denied/);
    }
    assert.match(judgeAudit(0, 'not json', '', 'clean').why, /unreadable/);
  });
});
