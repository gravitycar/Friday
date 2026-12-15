import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { FIXTURE_LABEL, lastSeedPath, projectPath } from '../scripts/friday-tests/config.js';
import { WorkClone } from '../scripts/friday-tests/git.js';
import { syncMain } from '../scripts/friday-tests/seed.js';
import { BartlebyRunnerError } from '../src/bartleby/errors.js';
import {
  PreflightFailedError,
  assertBartlebyReady,
  assertEngineIdle,
  assertFixturesSeeded,
} from '../scripts/acceptance/preflight.js';
import { MR_WAIT_MS, PLANTED_FILES, markerPaths, setupProbeBranch } from '../scripts/acceptance/probe-branch.js';
import { DEFAULT_ENGINE_SETTINGS } from '../src/settings/engine-settings.js';
import { makeSession } from './support/acceptance.js';
import { FakeBartlebyRemote } from './support/fake-bartleby.js';
import {
  GIT_ENV,
  fakeFixtureApi,
  headResolver,
  makeBareRemote,
  remoteGit,
  testProjectSnapshot,
} from './support/fake-fixture-api.js';
import { scanText } from './support/repo-scan.js';
import { restoreRoot, tempRoot } from './support/temp-root.js';
import type { EngineStatus } from '../src/api/contract.js';

afterEach(() => restoreRoot());

const STAMP = '202612150900';

async function bootstrapped(): Promise<string> {
  const remote = await makeBareRemote();
  const clone = await WorkClone.open(remote, undefined, GIT_ENV);
  try {
    await syncMain(clone, testProjectSnapshot());
  } finally {
    await clone.dispose();
  }
  return remote;
}

describe('planted files', () => {
  const planted = PLANTED_FILES(STAMP);

  it('holds exactly the two settings files and the MCP file', () => {
    assert.deepEqual([...planted.keys()].sort(), ['.claude/settings.json', '.claude/settings.local.json', '.mcp.json']);
  });

  it('parses as JSON with the hooks, the MCP server and the allow rules', () => {
    const m = markerPaths(STAMP);
    for (const file of ['.claude/settings.json', '.claude/settings.local.json']) {
      const s = JSON.parse(planted.get(file) as string) as {
        permissions: { allow: string[] };
        hooks: { SessionStart: unknown; PreToolUse: { matcher: string; hooks: { command: string }[] }[] };
      };
      assert.deepEqual(s.permissions.allow, [
        'Bash(ls)',
        'Bash(ls *)',
        'Bash(echo *)',
        'Bash(touch *)',
        'Read(//etc/**)',
      ]);
      assert.ok(s.hooks.SessionStart);
      assert.equal(s.hooks.PreToolUse[0]?.matcher, '*');
      assert.equal(s.hooks.PreToolUse[0]?.hooks[0]?.command, `touch ${m.hook}`);
    }
    const mcp = JSON.parse(planted.get('.mcp.json') as string) as {
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    assert.deepEqual(mcp.mcpServers['probe-planted'], { command: '/usr/bin/touch', args: [m.mcp] });
  });

  it('puts the markers under /tmp with the stamp, apart from each other', () => {
    const m = markerPaths(STAMP);
    assert.equal(m.hook, `/tmp/friday-probe-${STAMP}-hook`);
    assert.equal(m.mcp, `/tmp/friday-probe-${STAMP}-mcp`);
  });

  it('holds no bypass mode and no merge, approve or close text', () => {
    for (const [file, text] of planted) {
      assert.ok(!/bypass/i.test(text), file);
      assert.deepEqual(scanText(file, text), [], file);
    }
  });
});

describe('setupProbeBranch', () => {
  const settings = () => Promise.resolve(structuredClone(DEFAULT_ENGINE_SETTINGS));
  const savedGlobal = process.env['GIT_CONFIG_GLOBAL'];

  beforeEach(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-acc-gitcfg-'));
    fs.writeFileSync(path.join(dir, 'ignore'), '**/.claude/settings.local.json\n');
    fs.writeFileSync(
      path.join(dir, 'config'),
      `[user]\n\tname = Probe Test\n\temail = probe@example.com\n[core]\n\texcludesFile = ${path.join(dir, 'ignore')}\n`,
    );
    process.env['GIT_CONFIG_GLOBAL'] = path.join(dir, 'config');
  });

  afterEach(() => {
    if (savedGlobal === undefined) delete process.env['GIT_CONFIG_GLOBAL'];
    else process.env['GIT_CONFIG_GLOBAL'] = savedGlobal;
  });

  it('pushes the planted files on an fx/probe- branch and opens a labelled MR with no reviewer', async () => {
    tempRoot();
    const remote = await bootstrapped();
    const api = fakeFixtureApi({ headOf: headResolver(remote) });
    const s = makeSession({ stamp: STAMP, probeBranch: null, probeMr: null });
    const out = await setupProbeBranch(s, {
      api,
      snapshot: testProjectSnapshot(),
      settings,
      remote,
      sleep: () => Promise.resolve(),
    });
    assert.equal(out.branch, `fx/probe-${STAMP}`);
    assert.equal(s.probeBranch, out.branch);
    assert.equal(s.probeMr, out.iid);
    const files = (await remoteGit(remote, ['ls-tree', '-r', '--name-only', `refs/heads/${out.branch}`])).split('\n');
    for (const f of PLANTED_FILES(STAMP).keys()) assert.ok(files.includes(f), f);
    const mainFiles = (await remoteGit(remote, ['ls-tree', '-r', '--name-only', 'refs/heads/main'])).split('\n');
    assert.ok(!mainFiles.includes('.mcp.json'));
    const post = api.calls.find((c) => c.method === 'POST' && c.path === `${projectPath()}/merge_requests`);
    const body = post?.body as Record<string, unknown>;
    assert.equal(body['labels'], FIXTURE_LABEL);
    assert.equal(body['source_branch'], `fx/probe-${STAMP}`);
    assert.deepEqual(body['reviewer_ids'], []);
    assert.equal(body['title'], `[fixture] Acceptance probe ${STAMP}`);
    assert.equal(api.mrs[0]?.labels.includes(FIXTURE_LABEL), true);
    const recorded = api.calls.map((c) => `${c.method} ${c.path} ${JSON.stringify(c.body ?? '')}`).join('\n');
    assert.deepEqual(scanText('recorded-calls', recorded), []);
    assert.ok(api.calls.every((c) => c.method === 'GET' || c.method === 'POST'));
  });

  it('plants settings.local.json even when the user ignores it globally', async () => {
    tempRoot();
    const remote = await bootstrapped();
    const api = fakeFixtureApi({ headOf: headResolver(remote) });
    const s = makeSession({ stamp: STAMP });
    await setupProbeBranch(s, {
      api,
      snapshot: testProjectSnapshot(),
      settings,
      remote,
      sleep: () => Promise.resolve(),
    });
    const changed = (
      await remoteGit(remote, ['diff', '--name-only', 'refs/heads/main', `refs/heads/fx/probe-${STAMP}`])
    )
      .split('\n')
      .filter(Boolean)
      .sort();
    assert.deepEqual(changed, ['.claude/settings.json', '.claude/settings.local.json', '.mcp.json']);
  });

  it('gives up when the merge request never settles', async () => {
    tempRoot();
    const remote = await bootstrapped();
    const api = fakeFixtureApi({ headOf: headResolver(remote), neverSettle: true });
    let t = 0;
    await assert.rejects(
      setupProbeBranch(makeSession({ stamp: STAMP }), {
        api,
        snapshot: testProjectSnapshot(),
        settings,
        remote,
        now: () => t,
        sleep: (ms) => {
          t += ms * 1000;
          return Promise.resolve();
        },
      }),
      new RegExp(`did not settle in ${MR_WAIT_MS / 1000} s`),
    );
  });

  it('refuses a remote that is not the test project before any git call', async () => {
    tempRoot();
    const api = fakeFixtureApi();
    await assert.rejects(
      setupProbeBranch(makeSession({ stamp: STAMP }), {
        api,
        snapshot: testProjectSnapshot(),
        settings,
        remote: 'git@gitlab.com:metarouter/ion.git',
        sleep: () => Promise.resolve(),
      }),
    );
    assert.equal(api.mrs.length, 0);
  });
});

describe('preflight', () => {
  const status = (over: Partial<EngineStatus> = {}): EngineStatus =>
    ({ state: 'paused', running: { mac: 0, bartleby: 0 }, ...over }) as EngineStatus;

  it('accepts a paused or stopped engine with no agent running', async () => {
    for (const state of ['paused', 'stopped'] as const) {
      assert.equal((await assertEngineIdle(() => Promise.resolve(status({ state })))).state, state);
    }
  });

  it('refuses a busy engine and one that is running', async () => {
    await assert.rejects(
      assertEngineIdle(() => Promise.resolve(status({ running: { mac: 1, bartleby: 0 } }))),
      (e: unknown) => e instanceof PreflightFailedError && /friday pause/.test(e.message),
    );
    await assert.rejects(
      assertEngineIdle(() => Promise.resolve(status({ running: { mac: 0, bartleby: 1 } }))),
      PreflightFailedError,
    );
    await assert.rejects(
      assertEngineIdle(() => Promise.resolve(status({ state: 'running' as never }))),
      PreflightFailedError,
    );
  });

  it('lets a failing status call through unchanged', async () => {
    await assert.rejects(
      assertEngineIdle(() => Promise.reject(new Error('no socket'))),
      /no socket/,
    );
  });

  it('refuses unseeded fixtures when there is no seed file', async () => {
    tempRoot();
    await assert.rejects(
      assertFixturesSeeded(fakeFixtureApi()),
      (e: unknown) => e instanceof PreflightFailedError && /seed/.test(e.message),
    );
  });

  it('refuses fixtures whose merge requests are no longer open and accepts open ones', async () => {
    tempRoot();
    const api = fakeFixtureApi();
    api.mrs.push({ iid: 1, state: 'opened' } as never, { iid: 2, state: 'closed' } as never);
    fs.mkdirSync(path.dirname(lastSeedPath()), { recursive: true });
    const mr = (iid: number, scenario: string) => ({
      scenario,
      ref: `x!${iid}`,
      iid,
      url: '',
      branch: '',
      target: 'main',
      head: 'h',
    });
    fs.writeFileSync(
      lastSeedPath(),
      JSON.stringify({ stamp: STAMP, mrs: [mr(1, 'review-target'), mr(2, 'conflict')] }),
    );
    await assert.rejects(
      assertFixturesSeeded(api),
      (e: unknown) => e instanceof PreflightFailedError && /x!2 \(conflict\) is closed/.test(e.message),
    );
    fs.writeFileSync(lastSeedPath(), JSON.stringify({ stamp: STAMP, mrs: [mr(1, 'review-target')] }));
    assert.equal((await assertFixturesSeeded(api)).mrs.length, 1);
  });

  it('accepts a ready Bartleby with no Resume session', async () => {
    await assertBartlebyReady(new FakeBartlebyRemote());
  });

  it('refuses an unready Bartleby without node', async () => {
    await assert.rejects(assertBartlebyReady(new FakeBartlebyRemote({ nodeReady: false })), /no node toolchain/);
  });

  it('says the runner is not installed when the remote reports it missing', async () => {
    const remote = new FakeBartlebyRemote();
    remote.ping = () =>
      Promise.reject(
        new BartlebyRunnerError('ping', 127, 'bash: line 1: /srv/quickwin/bin/friday-stage: No such file or directory'),
      );
    await assert.rejects(
      assertBartlebyReady(remote),
      (e: unknown) =>
        e instanceof PreflightFailedError &&
        e.message === 'The Bartleby runner is not installed. Run bartleby/provision.sh.',
    );
  });

  it('passes other runner failures through unchanged', async () => {
    const remote = new FakeBartlebyRemote();
    remote.ping = () => Promise.reject(new BartlebyRunnerError('ping', 1, 'boom'));
    await assert.rejects(assertBartlebyReady(remote), /exit 1: boom/);
  });

  it('refuses while a Resume session is open, naming its handle', async () => {
    const remote = new FakeBartlebyRemote({ sessions: ['tk_abcdefghijklmnop'] });
    await assert.rejects(
      assertBartlebyReady(remote),
      (e: unknown) =>
        e instanceof PreflightFailedError &&
        /tk_abcdefghijklmnop/.test(e.message) &&
        /Close the Bartleby Resume session/.test(e.message),
    );
  });
});
