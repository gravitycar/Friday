import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  BartlebyResumeOpenError,
  BartlebyRunnerError,
  BartlebyUnreachableError,
  BranchMovedError,
  RunFilesMismatchError,
} from '../src/bartleby/errors.js';
import { RESUME_DURING_RUN_NOTE, SWEEP_FAILED_NOTE, BARTLEBY_REPORTING } from '../src/bartleby/launcher.js';
import { UnknownRepoError } from '../src/jobs/errors.js';
import { runFilesRoot, snapshotsRoot } from '../src/paths.js';
import { HostNotAllowedError, RunLaunchError } from '../src/runs/errors.js';
import { NO_REPORT_NOTE } from '../src/runs/outcome.js';
import { MrHeadMovedError } from '../src/workspace/errors.js';
import { makeBartlebyRig, claudeFor, type BartlebyRig } from './support/bartleby-rig.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(() => {
  restoreRoot();
});

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_C = 'c'.repeat(40);
const HEAD = 'd'.repeat(40);

function stageOf(rig: BartlebyRig): string {
  const dirs = [...rig.remote.captured.values()];
  assert.equal(dirs.length, 1);
  return dirs[0] as string;
}

function runJson(rig: BartlebyRig): {
  runKey: string;
  workDir: string;
  clone: { url: string; branch: string } | null;
  ionEnv: boolean;
  argv: string[];
  env: Record<string, string>;
} {
  return JSON.parse(fs.readFileSync(path.join(stageOf(rig), 'run.json'), 'utf8')) as ReturnType<typeof runJson>;
}

function localLeftovers(): number {
  const count = (d: string): number => (fs.existsSync(d) ? fs.readdirSync(d).length : 0);
  return count(runFilesRoot()) + count(snapshotsRoot());
}

function rebaseValues(sha: string): string {
  return JSON.stringify({
    mr_url: 'https://gitlab.com/metarouter/ion/-/merge_requests/5',
    source_branch: 'feat-x',
    target_branch: 'master',
    last_seen_sha: sha,
  });
}

function rebaseTask(rig: BartlebyRig, over: { parent?: string; ref?: string; sha?: string } = {}) {
  return rig.task({
    job: 'rebases',
    ref: over.ref ?? 'metarouter/ion!5',
    prompt: rebaseValues(over.sha ?? SHA_A),
    ...(over.parent ? { parent: over.parent } : {}),
  });
}

async function runOnce(rig: BartlebyRig, task: ReturnType<BartlebyRig['task']>, signal?: AbortSignal) {
  return rig.launcher().run(await rig.request(task, signal));
}

describe('BartlebyRunLauncher run record and files', () => {
  it('records a run that ends without a report and cleans up', async () => {
    const rig = await makeBartlebyRig({ head: HEAD });
    const task = rig.task({ job: 'ad-hoc', ref: 'adhoc-1', prompt: 'do the work' });
    claudeFor(rig, task);
    const report = await runOnce(rig, task);
    assert.equal(report?.outcome, 'no_report', report?.detail ?? '');
    const row = rig.store.tasks.get(task.handle);
    assert.equal(row.status, 'needs feedback');
    assert.ok(row.notes.includes(NO_REPORT_NOTE));
    const run = rig.store.runs.forTask(task.handle)[0];
    assert.equal(run?.host, 'bartleby');
    assert.equal(run?.folder, `/srv/quickwin/work/${task.handle}`);
    assert.equal(run?.session_id, 'sess-1');
    assert.equal(run?.job_folder_dirty, false);
    assert.match(run?.job_commit ?? '', /^[0-9a-f]{40}$/);
    assert.equal(
      rig.store.handled.get('ad-hoc', `bartleby-clone:${task.handle}`)?.value,
      `/srv/quickwin/work/${task.handle}`,
    );
    assert.deepEqual(rig.remote.calls, ['upload', 'seal', 'prepare', 'startRun', 'finish', 'removeRunFiles']);
    assert.equal(localLeftovers(), 0);
  });

  it('builds the same locked-down arguments and environment as the Mac', async () => {
    const rig = await makeBartlebyRig();
    const task = rig.task({ job: 'ad-hoc', ref: 'adhoc-1', prompt: 'x' });
    claudeFor(rig, task);
    await runOnce(rig, task);
    const cfg = runJson(rig);
    const at = (flag: string): string | undefined => cfg.argv[cfg.argv.indexOf(flag) + 1];
    assert.equal(at('--setting-sources'), '');
    assert.equal(at('--permission-mode'), 'dontAsk');
    assert.ok(cfg.argv.includes('--strict-mcp-config'));
    assert.ok(!cfg.argv.includes('--mcp-config'));
    assert.equal(at('--plugin-dir'), `/srv/quickwin/runs/${cfg.runKey}/job`);
    assert.equal(at('--settings'), `/srv/quickwin/runs/${cfg.runKey}/settings/settings.json`);
    assert.equal(cfg.env['GIT_CONFIG_GLOBAL'], '/srv/quickwin/etc/gitconfig');
    assert.equal(cfg.env['HOME'], '/home/quickwin');
    assert.equal(cfg.env['GIT_EDITOR'], '/usr/bin/true');
    assert.equal(cfg.env['GIT_SEQUENCE_EDITOR'], '/usr/bin/true');
    assert.equal(cfg.env['EDITOR'], '/usr/bin/true');
    assert.equal(cfg.env['CLAUDE_CODE_DISABLE_CLAUDE_MDS'], '1');
    assert.equal(cfg.env['CLAUDE_CODE_DISABLE_AUTO_MEMORY'], '1');
    assert.equal(cfg.env['CLAUDE_CODE_OAUTH_TOKEN'], undefined);
    assert.ok(!JSON.stringify(cfg.env).includes('glpat'));
    assert.equal(cfg.clone, null);
    assert.equal(cfg.ionEnv, false);
  });

  it('renders the run files for the Bartleby folders', async () => {
    const rig = await makeBartlebyRig();
    const task = rig.task({ job: 'ad-hoc', ref: 'adhoc-1', prompt: 'x' });
    claudeFor(rig, task);
    await runOnce(rig, task);
    const settings = path.join(stageOf(rig), 'settings');
    assert.deepEqual(fs.readdirSync(settings).sort(), [
      'guard-config.json',
      'merge-guard.mjs',
      'merge-guard.sh',
      'settings.json',
    ]);
    assert.ok(
      fs
        .readFileSync(path.join(settings, 'merge-guard.sh'), 'utf8')
        .includes("'/srv/quickwin/toolchains/node-22.23.4/bin/node'"),
    );
    const guard = JSON.parse(fs.readFileSync(path.join(settings, 'guard-config.json'), 'utf8')) as {
      workDir: string;
    };
    assert.equal(guard.workDir, `/srv/quickwin/work/${task.handle}`);
    assert.ok(!('probePassThrough' in guard));
    assert.ok(!fs.readFileSync(path.join(settings, 'guard-config.json'), 'utf8').includes('probePassThrough'));
    const text = fs.readFileSync(path.join(settings, 'settings.json'), 'utf8');
    assert.match(text, /"matcher": "Bash"/);
    assert.ok(text.includes(`/srv/quickwin/runs/${runJson(rig).runKey}/settings/merge-guard.sh`));
    assert.ok(!text.includes(rig.base));
  });

  it('gives the prompt the job folder on Bartleby and the reporting rule', async () => {
    const rig = await makeBartlebyRig();
    const task = rig.task({ job: 'ad-hoc', ref: 'adhoc-1', prompt: 'x' });
    claudeFor(rig, task);
    await runOnce(rig, task);
    const prompt = fs.readFileSync(path.join(stageOf(rig), 'prompt.md'), 'utf8');
    assert.ok(prompt.includes(`Skills live in /srv/quickwin/runs/${runJson(rig).runKey}/job.`));
    assert.ok(prompt.endsWith(BARTLEBY_REPORTING));
    assert.ok(!prompt.includes(rig.base));
    assert.ok(fs.existsSync(path.join(stageOf(rig), 'job', 'job.md')));
  });

  it('tells the agent how to hand back commits and never to push', () => {
    assert.match(BARTLEBY_REPORTING, /\.friday\/outbox\.json/);
    assert.ok(
      BARTLEBY_REPORTING.includes(
        'git bundle create .friday/handback.bundle <branch> --not origin/<target branch> origin/<branch>',
      ),
    );
    assert.ok(BARTLEBY_REPORTING.includes('"action": "push_branch"'));
    assert.ok(BARTLEBY_REPORTING.includes('force_push_branch'));
    assert.match(BARTLEBY_REPORTING, /Never push\./);
    assert.match(BARTLEBY_REPORTING, /rebase task/);
  });

  it('tells the agent .friday exists, to write the outbox with Write, and to always report', () => {
    assert.match(BARTLEBY_REPORTING, /`\.friday\/` already exists there; never create it/);
    assert.match(BARTLEBY_REPORTING, /with the Write tool, never shell redirection/);
    assert.match(BARTLEBY_REPORTING, /as a command on its own, not chained with any other/);
    assert.match(BARTLEBY_REPORTING, /Always write the outbox before exiting/);
    assert.ok(
      BARTLEBY_REPORTING.includes(
        'finish with status "needs feedback", no actions, and notes saying what failed. Never exit without the file.',
      ),
    );
  });

  it('takes the clone branch from the merge request when the task has none', async () => {
    const rig = await makeBartlebyRig();
    const task = rig.task({
      job: 'mr-comments',
      ref: 'metarouter/ion!5',
      prompt: JSON.stringify({ mr_url: 'https://gitlab.com/metarouter/ion/-/merge_requests/5', threads: 'none' }),
    });
    claudeFor(rig, task);
    await runOnce(rig, task);
    const cfg = runJson(rig);
    assert.deepEqual(cfg.clone, { url: 'https://gitlab.com/metarouter/ion.git', branch: 'feat-x' });
    assert.equal(cfg.ionEnv, true);
  });

  it('does not copy the Ion environment for other repos', async () => {
    const rig = await makeBartlebyRig();
    const task = rig.task({
      job: 'mr-comments',
      ref: 'metarouter/roost!5',
      prompt: JSON.stringify({ mr_url: 'https://gitlab.com/metarouter/roost/-/merge_requests/5', threads: 'none' }),
    });
    claudeFor(rig, task);
    await runOnce(rig, task);
    const cfg = runJson(rig);
    assert.equal(cfg.clone?.url, 'https://gitlab.com/metarouter/roost.git');
    assert.equal(cfg.ionEnv, false);
  });

  it('refuses a job that has no Bartleby host', async () => {
    const rig = await makeBartlebyRig();
    const task = rig.task({ job: 'reviews', ref: 'metarouter/ion!5', prompt: '{}' });
    await assert.rejects(runOnce(rig, task), HostNotAllowedError);
    assert.deepEqual(rig.remote.calls, []);
  });

  it('refuses a repo that is not configured', async () => {
    const rig = await makeBartlebyRig();
    const task = rebaseTask(rig, { ref: 'other/repo!1' });
    await assert.rejects(runOnce(rig, task), UnknownRepoError);
    assert.deepEqual(rig.remote.calls, []);
    assert.equal(localLeftovers(), 0);
  });
});

describe('BartlebyRunLauncher copy check', () => {
  it('refuses a run whose copy on Bartleby differs and opens no run', async () => {
    const rig = await makeBartlebyRig({ corruptSeal: true });
    const task = rig.task({ job: 'ad-hoc', ref: 'adhoc-1', prompt: 'x' });
    const err = await runOnce(rig, task).catch((e: unknown) => e);
    assert.ok(err instanceof RunFilesMismatchError);
    assert.deepEqual(err.files, ['prompt.md']);
    assert.ok(!rig.remote.calls.includes('prepare'));
    assert.ok(rig.remote.calls.includes('removeRunFiles'));
    assert.equal(rig.store.runs.forTask(task.handle).length, 0);
    assert.equal(localLeftovers(), 0);
  });

  it('refuses a run when Bartleby has no node', async () => {
    const rig = await makeBartlebyRig({ nodeReady: false });
    const task = rig.task({ job: 'ad-hoc', ref: 'adhoc-1', prompt: 'x' });
    await assert.rejects(runOnce(rig, task), RunLaunchError);
    assert.ok(!rig.remote.calls.includes('prepare'));
    assert.equal(rig.store.runs.forTask(task.handle).length, 0);
  });
});

describe('BartlebyRunLauncher moved branch', () => {
  it('fails a child at once when the branch moved, before any clone', async () => {
    const rig = await makeBartlebyRig();
    rig.mr.sha = SHA_B;
    const parent = rebaseTask(rig);
    const child = rebaseTask(rig, { parent: parent.handle });
    const err = await runOnce(rig, child).catch((e: unknown) => e);
    assert.ok(err instanceof BranchMovedError);
    assert.equal(
      err.message,
      `The branch moved from ${SHA_A.slice(0, 8)} to ${SHA_B.slice(0, 8)} after Friday planned this task, so Friday did not start it.`,
    );
    assert.equal(err.transient, false);
    assert.deepEqual(rig.remote.calls, []);
    assert.equal(localLeftovers(), 0);
  });

  it('defers a top-level task when the head moved, before any clone', async () => {
    const rig = await makeBartlebyRig();
    rig.mr.sha = SHA_B;
    const task = rebaseTask(rig);
    const err = await runOnce(rig, task).catch((e: unknown) => e);
    assert.ok(err instanceof MrHeadMovedError);
    assert.ok(!(err instanceof BranchMovedError));
    assert.deepEqual(rig.remote.calls, []);
  });

  it('applies the same split when the clone head differs from the plan', async () => {
    const rig = await makeBartlebyRig({ head: SHA_C });
    const top = rebaseTask(rig);
    await assert.rejects(runOnce(rig, top), MrHeadMovedError);
    assert.deepEqual(rig.remote.calls.slice(0, 3), ['upload', 'seal', 'prepare']);
    assert.ok(!rig.remote.calls.includes('startRun'));
    assert.equal(rig.store.runs.forTask(top.handle).length, 0);
    assert.ok(rig.remote.calls.includes('removeRunFiles'));

    const rig2 = await makeBartlebyRig({ head: SHA_C });
    const parent = rebaseTask(rig2);
    const child = rebaseTask(rig2, { parent: parent.handle });
    await assert.rejects(runOnce(rig2, child), BranchMovedError);
    assert.equal(rig2.store.runs.forTask(child.handle).length, 0);
  });

  it('starts when the branch and the clone head match the plan', async () => {
    const rig = await makeBartlebyRig({ head: SHA_A });
    const task = rebaseTask(rig);
    claudeFor(rig, task);
    const report = await runOnce(rig, task);
    assert.equal(report?.outcome, 'no_report');
  });
});

describe('BartlebyRunLauncher outcomes', () => {
  it('leaves the task alone when the handback reported', async () => {
    const files = { outbox: { kind: 'file' as const, size: 2 }, bundle: null };
    const rig = await makeBartlebyRig({ head: HEAD, files });
    rig.handback.reported = true;
    const task = rig.task({ job: 'ad-hoc', ref: 'adhoc-1', prompt: 'x' });
    claudeFor(rig, task);
    const report = await runOnce(rig, task);
    assert.equal(report?.outcome, 'reported');
    assert.equal(rig.store.tasks.get(task.handle).status, 'in progress');
    assert.equal(rig.handback.calls.length, 1);
    const ctx = rig.handback.calls[0];
    assert.equal(ctx?.folder, `/srv/quickwin/work/${task.handle}`);
    assert.equal(ctx?.cloneHead, HEAD);
    assert.deepEqual(ctx?.files, files);
    assert.match(ctx?.runKey ?? '', new RegExp(`^${task.handle}-\\d{14}-[0-9a-f]{4}$`));
  });

  it('notes a handback that throws and escalates the run', async () => {
    const rig = await makeBartlebyRig();
    rig.handback.failWith = new Error('bundle is broken');
    const task = rig.task({ job: 'ad-hoc', ref: 'adhoc-1', prompt: 'x' });
    claudeFor(rig, task);
    const report = await runOnce(rig, task);
    assert.equal(report?.outcome, 'no_report');
    const row = rig.store.tasks.get(task.handle);
    assert.ok(row.notes.includes("Friday could not read the run's results: bundle is broken"));
    assert.equal(row.status, 'needs feedback');
  });

  it('skips the handback and cleans up when Mike stops the run', async () => {
    const ctrl = new AbortController();
    const rig = await makeBartlebyRig({
      onCall: (name) => {
        if (name === 'startRun') ctrl.abort('stop');
      },
    });
    const task = rig.task({ job: 'ad-hoc', ref: 'adhoc-1', prompt: 'x' });
    claudeFor(rig, task, { hold: true });
    const report = await runOnce(rig, task, ctrl.signal);
    assert.equal(report?.outcome, 'stopped');
    assert.ok(rig.remote.calls.includes('stopAll'));
    assert.equal(rig.handback.calls.length, 0);
    const row = rig.store.tasks.get(task.handle);
    assert.equal(row.status, 'needs feedback');
    assert.ok(row.notes.includes('Stopped by Mike.'));
    assert.ok(rig.remote.calls.includes('removeRunFiles'));
  });

  it('stops a cancelled run without a note', async () => {
    const ctrl = new AbortController();
    const rig = await makeBartlebyRig({
      onCall: (name) => {
        if (name === 'startRun') ctrl.abort('cancelled');
      },
    });
    const task = rig.task({ job: 'ad-hoc', ref: 'adhoc-1', prompt: 'x' });
    claudeFor(rig, task, { hold: true });
    const report = await runOnce(rig, task, ctrl.signal);
    assert.equal(report?.outcome, 'stopped');
    assert.ok(!rig.store.tasks.get(task.handle).notes.includes('Stopped by Mike.'));
    assert.equal(rig.handback.calls.length, 0);
  });

  it('leaves the run open and returns null on shutdown', async () => {
    const ctrl = new AbortController();
    const rig = await makeBartlebyRig({
      onCall: (name) => {
        if (name === 'startRun') ctrl.abort('shutdown');
      },
    });
    const task = rig.task({ job: 'ad-hoc', ref: 'adhoc-1', prompt: 'x' });
    claudeFor(rig, task, { hold: true });
    const report = await runOnce(rig, task, ctrl.signal);
    assert.equal(report, null);
    assert.ok(rig.remote.calls.includes('stopAll'));
    assert.equal(rig.store.runs.forTask(task.handle)[0]?.ended_at, null);
    assert.equal(rig.handback.calls.length, 0);
    assert.equal(localLeftovers(), 0);
  });

  it('stops a run that loads an unexpected plugin', async () => {
    const rig = await makeBartlebyRig();
    const task = rig.task({ job: 'ad-hoc', ref: 'adhoc-1', prompt: 'x' });
    claudeFor(rig, task, { fixture: 'rogue-plugin', hold: true });
    const report = await runOnce(rig, task);
    assert.equal(report?.outcome, 'failed');
    assert.ok(report?.detail?.includes('metarouter'));
    assert.ok(rig.remote.calls.includes('stopAll'));
    assert.equal(rig.handback.calls.length, 0);
    assert.equal(rig.store.tasks.get(task.handle).status, 'needs feedback');
  });

  it('waits for the remote stop to finish before it collects results after an init problem', async () => {
    const rig = await makeBartlebyRig({ stopDelayMs: 150 });
    const task = rig.task({ job: 'ad-hoc', ref: 'adhoc-1', prompt: 'x' });
    claudeFor(rig, task, { fixture: 'rogue-plugin', hold: true });
    const report = await runOnce(rig, task);
    const calls = rig.remote.calls;
    assert.ok(calls.indexOf('stopAll:done') >= 0);
    assert.ok(calls.indexOf('stopAll:done') < calls.indexOf('finish'), calls.join(','));
    assert.equal(report?.outcome, 'failed');
    const notes = rig.store.tasks.get(task.handle).notes;
    assert.ok(notes.includes('did not start safely'), notes);
    assert.ok(!notes.includes("could not collect the run's results"), notes);
  });

  it('returns null and escalates when stopped before a run record exists', async () => {
    const ctrl = new AbortController();
    const rig = await makeBartlebyRig({
      onCall: (name) => {
        if (name === 'prepare') ctrl.abort('stop');
      },
    });
    const task = rig.task({ job: 'ad-hoc', ref: 'adhoc-1', prompt: 'x' });
    const report = await runOnce(rig, task, ctrl.signal);
    assert.equal(report, null);
    const row = rig.store.tasks.get(task.handle);
    assert.equal(row.status, 'needs feedback');
    assert.ok(row.notes.includes('Stopped by Mike.'));
    assert.equal(rig.store.runs.forTask(task.handle).length, 0);
    assert.ok(rig.remote.calls.includes('removeRunFiles'));
    assert.equal(localLeftovers(), 0);
  });

  it('returns null without a note when cancelled before a run record exists', async () => {
    const ctrl = new AbortController();
    const rig = await makeBartlebyRig({
      onCall: (name) => {
        if (name === 'upload') ctrl.abort('cancelled');
      },
    });
    const task = rig.task({ job: 'ad-hoc', ref: 'adhoc-1', prompt: 'x' });
    const report = await runOnce(rig, task, ctrl.signal);
    assert.equal(report, null);
    assert.ok(!rig.store.tasks.get(task.handle).notes.includes('Stopped by Mike.'));
    assert.equal(rig.store.runs.forTask(task.handle).length, 0);
  });
});

describe('BartlebyRunLauncher finish errors', () => {
  const cases: [string, Error, (note: string) => boolean][] = [
    ['a Resume session opened', new BartlebyResumeOpenError(), (n) => n === RESUME_DURING_RUN_NOTE],
    ['the sweep failed', new BartlebyRunnerError('finish', 75, 'left 2'), (n) => n === SWEEP_FAILED_NOTE],
    [
      'Bartleby stopped answering',
      new BartlebyUnreachableError('gone'),
      (n) => n.startsWith("Friday could not collect the run's results from Bartleby: gone"),
    ],
    [
      'the runner failed in another way',
      new BartlebyRunnerError('finish', 1, 'boom'),
      (n) => n.startsWith("Friday could not collect the run's results from Bartleby:"),
    ],
  ];
  for (const [name, error, matches] of cases) {
    it(`fails the run, skips the handback and closes the record when ${name}`, async () => {
      const rig = await makeBartlebyRig();
      rig.remote.failures.set('finish', error);
      const task = rig.task({ job: 'ad-hoc', ref: 'adhoc-1', prompt: 'x' });
      claudeFor(rig, task);
      const report = await runOnce(rig, task);
      assert.equal(report?.outcome, 'failed');
      assert.ok(matches(report?.detail ?? ''));
      assert.equal(rig.handback.calls.length, 0);
      const run = rig.store.runs.forTask(task.handle)[0];
      assert.equal(run?.outcome, 'failed');
      assert.notEqual(run?.ended_at, null);
      const row = rig.store.tasks.get(task.handle);
      assert.equal(row.status, 'needs feedback');
      assert.ok(matches(row.notes));
    });
  }

  it('ends the run failed when the run cannot even start', async () => {
    const rig = await makeBartlebyRig();
    rig.remote.failures.set('startRun', new Error('boom'));
    const task = rig.task({ job: 'ad-hoc', ref: 'adhoc-1', prompt: 'x' });
    const report = await runOnce(rig, task);
    assert.equal(report?.outcome, 'failed');
    assert.equal(report?.detail, 'The run could not finish: boom.');
    const run = rig.store.runs.forTask(task.handle)[0];
    assert.equal(run?.outcome, 'failed');
    assert.notEqual(run?.ended_at, null);
    assert.equal(rig.store.tasks.get(task.handle).status, 'needs feedback');
    assert.ok(rig.remote.calls.includes('removeRunFiles'));
  });

  it('only warns when the run files cannot be removed on Bartleby', async () => {
    const rig = await makeBartlebyRig();
    rig.remote.failures.set('removeRunFiles', new Error('ssh down'));
    const task = rig.task({ job: 'ad-hoc', ref: 'adhoc-1', prompt: 'x' });
    claudeFor(rig, task);
    const report = await runOnce(rig, task);
    assert.equal(report?.outcome, 'no_report');
    assert.ok(rig.logs.some((l) => l.includes('could not remove the run files on Bartleby')));
    assert.equal(localLeftovers(), 0);
  });
});
