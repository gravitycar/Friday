import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { runFilesRoot, snapshotsRoot } from '../src/paths.js';
import { HostNotAllowedError } from '../src/runs/errors.js';
import { NO_REPORT_NOTE } from '../src/runs/outcome.js';
import { sweepRunFiles } from '../src/runs/launcher.js';
import { fakeClaude, fakeClaudePids, fixtureLines, waitForFile } from './support/fake-claude.js';
import { AD_HOC_MD, makeJobCheckout, makeRunRig } from './support/run-rig.js';
import { loadJob } from '../src/jobs/job-file.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(() => {
  restoreRoot();
});

describe('MacRunLauncher', { timeout: 60_000 }, () => {
  it('escalates a run that ends without a report and records the run', async () => {
    const rig = await makeRunRig();
    const report = await rig.launcher({ lines: fixtureLines('success') }).run({ task: rig.task, job: rig.job });
    assert.equal(report?.outcome, 'no_report');
    const task = rig.store.tasks.get(rig.task.handle);
    assert.equal(task.status, 'needs feedback');
    assert.ok(task.notes.includes(NO_REPORT_NOTE));
    const run = rig.store.runs.forTask(rig.task.handle)[0];
    assert.equal(run?.session_id, 'sess-1');
    assert.equal(run?.cost_usd, 0.12);
    assert.equal(run?.job_folder_dirty, false);
    assert.match(run?.job_commit ?? '', /^[0-9a-f]{40}$/);
    assert.equal(fs.readFileSync(path.join(rig.dump, 'stdin'), 'utf8').includes('look at things'), true);
    assert.equal(fs.existsSync(runFilesRoot()) ? fs.readdirSync(runFilesRoot()).length : 0, 0);
    assert.equal(fs.existsSync(snapshotsRoot()) ? fs.readdirSync(snapshotsRoot()).length : 0, 0);
    assert.equal(rig.folders.lease(rig.task.handle).handle, rig.task.handle);
  });

  it('upgrades a plain seen marker when a task starts in a live job', async () => {
    const rig = await makeRunRig();
    const live = { ...rig.job, settings: { ...rig.job.settings, mode: 'live' as const } };
    rig.store.handled.mark(rig.task.job, `seen:${rig.task.ref}`, 'abc');
    await rig.launcher({ lines: fixtureLines('success') }).run({ task: rig.task, job: live });
    assert.equal(rig.store.handled.get(rig.task.job, `seen:${rig.task.ref}`)?.value, 'live abc');
  });

  it('keeps the task alone when the run reported', async () => {
    const rig = await makeRunRig();
    const hold = path.join(path.dirname(rig.dump), 'go');
    const launcher = rig.launcher({ lines: fixtureLines('success'), holdUntil: hold }, { keepRunFiles: true });
    const pending = launcher.run({ task: rig.task, job: rig.job });
    await waitForFile(path.join(rig.dump, 'argv'));
    const argv = fs.readFileSync(path.join(rig.dump, 'argv'), 'utf8').split('\n');
    const mcp = JSON.parse(fs.readFileSync(argv[argv.indexOf('--mcp-config') + 1] as string, 'utf8')) as {
      mcpServers: { friday: { env: { FRIDAY_RUN_BINDING: string } } };
    };
    rig.bindings.markReported(mcp.mcpServers.friday.env.FRIDAY_RUN_BINDING);
    fs.writeFileSync(hold, '');
    const report = await pending;
    assert.equal(report?.outcome, 'reported');
    assert.equal(rig.store.tasks.get(rig.task.handle).status, 'in progress');
    assert.equal(rig.bindings.resolve(mcp.mcpServers.friday.env.FRIDAY_RUN_BINDING), undefined);
    await sweepRunFiles();
  });

  it('stops a run that loads an unexpected plugin', async () => {
    const rig = await makeRunRig();
    const hold = path.join(path.dirname(rig.dump), 'never');
    const report = await rig
      .launcher({ lines: fixtureLines('rogue-plugin'), holdUntil: hold })
      .run({ task: rig.task, job: rig.job });
    assert.equal(report?.outcome, 'failed');
    assert.ok(report?.detail?.includes('metarouter'));
    assert.equal(rig.store.tasks.get(rig.task.handle).status, 'needs feedback');
  });

  it('keeps the agent environment free of engine secrets', async () => {
    const rig = await makeRunRig();
    process.env['GITLAB_TOKEN'] = 'glpat-' + 'x'.repeat(20); // gitleaks:allow
    try {
      await rig.launcher({ lines: fixtureLines('success') }).run({ task: rig.task, job: rig.job });
    } finally {
      delete process.env['GITLAB_TOKEN'];
    }
    const env = fs.readFileSync(path.join(rig.dump, 'env'), 'utf8');
    assert.ok(!env.includes('GITLAB_TOKEN'));
    assert.ok(env.includes('CLAUDE_CODE_DISABLE_AUTO_MEMORY=1'));
  });

  it('tags the agent with its run key and records the spawned pid on the run row', async () => {
    const rig = await makeRunRig();
    const hold = path.join(path.dirname(rig.dump), 'go');
    const pending = rig
      .launcher({ lines: fixtureLines('success'), holdUntil: hold })
      .run({ task: rig.task, job: rig.job });
    await waitForFile(path.join(rig.dump, 'argv'));
    await waitForFile(path.join(rig.dump, 'pid'));
    const [open] = rig.store.runs.open();
    assert.match(open?.run_key ?? '', new RegExp(`^${rig.task.handle}-\\d{14}-[0-9a-f]{4}$`));
    assert.equal(open?.pid, fakeClaudePids(rig.dump).claude);
    const env = fs.readFileSync(path.join(rig.dump, 'env'), 'utf8').split('\n');
    assert.ok(env.includes(`FRIDAY_RUN=${open?.run_key}`));
    fs.writeFileSync(hold, '');
    await pending;
  });

  it('returns null and leaves the run open on shutdown', async () => {
    const rig = await makeRunRig();
    const hold = path.join(path.dirname(rig.dump), 'never');
    const ac = new AbortController();
    const pending = rig
      .launcher({ lines: fixtureLines('success'), holdUntil: hold })
      .run({ task: rig.task, job: rig.job, signal: ac.signal });
    await waitForFile(path.join(rig.dump, 'argv'));
    ac.abort('shutdown');
    assert.equal(await pending, null);
    assert.equal(rig.store.runs.open().length, 1);
    assert.equal(rig.store.tasks.get(rig.task.handle).status, 'in progress');
  });

  it('refuses a job with no Mac host before any run starts', async () => {
    const rig = await makeRunRig();
    const task = { ...rig.task, job: 'rebases' as const };
    await assert.rejects(
      rig.launcher({ lines: [] }).run({ task, job: { ...rig.job, key: 'rebases' } }),
      HostNotAllowedError,
    );
    assert.equal(rig.store.runs.forTask(rig.task.handle).length, 0);
  });

  it('passes the isolation flags, a bypass-free settings folder and a token-free env to the process', async () => {
    const rig = await makeRunRig();
    await rig
      .launcher({ lines: fixtureLines('success') }, { keepRunFiles: true })
      .run({ task: rig.task, job: rig.job });
    const argv = fs.readFileSync(path.join(rig.dump, 'argv'), 'utf8').split('\n');
    assert.equal(argv[argv.indexOf('--setting-sources') + 1], '');
    assert.equal(argv[argv.indexOf('--permission-mode') + 1], 'dontAsk');
    assert.ok(argv.includes('--strict-mcp-config'));
    const settingsPath = argv[argv.indexOf('--settings') + 1] as string;
    const texts = [
      ...fs
        .readdirSync(path.dirname(settingsPath))
        .map((f) => fs.readFileSync(path.join(path.dirname(settingsPath), f), 'utf8')),
      fs.readFileSync(argv[argv.indexOf('--mcp-config') + 1] as string, 'utf8'),
      argv.join('\n'),
    ].join('\n');
    assert.ok(!texts.includes(['dangerously', 'skip', 'permissions'].join('-')));
    assert.ok(!new RegExp(`(?<![A-Za-z])${['bypass', 'Permissions'].join('')}(?![A-Za-z])`).test(texts));
    const env = fs.readFileSync(path.join(rig.dump, 'env'), 'utf8');
    assert.ok(env.includes('CLAUDE_CODE_DISABLE_CLAUDE_MDS=1'));
    assert.ok(!/TOKEN|SECRET|API_KEY|AUTH_SOCK|CLAUDE_CONFIG_DIR/.test(env));
    await sweepRunFiles();
  });

  it('keeps each run on the job text it started with', async () => {
    const rig = await makeRunRig();
    const v2Text = AD_HOC_MD.replace('{{task_prompt}}', 'VERSION TWO {{task_prompt}}');
    const v2Checkout = await makeJobCheckout(v2Text);
    const loaded = await loadJob(v2Checkout, 'ad-hoc');
    if (!loaded.ok) throw new Error('v2 job did not load');
    const taskB = rig.store.tasks.create({
      job: 'ad-hoc',
      ref: 'adhoc-2',
      subject: 'two',
      created_by: 'mike',
      prompt: 'second',
    });
    const hold = path.join(path.dirname(rig.dump), 'go');
    const pendingA = rig
      .launcher({ lines: fixtureLines('success'), holdUntil: hold }, { keepRunFiles: true })
      .run({ task: rig.task, job: rig.job });
    await waitForFile(path.join(rig.dump, 'argv'));
    const dumpB = path.join(path.dirname(rig.dump), 'dump-b');
    const binB = fakeClaude(path.join(path.dirname(rig.dump), 'bin-b'), {
      lines: fixtureLines('success'),
      dump: dumpB,
    });
    const reportB = await rig
      .launcher({ lines: fixtureLines('success') }, { claudeBin: binB })
      .run({ task: taskB, job: loaded.job });
    assert.equal(reportB?.outcome, 'no_report');
    const argvA = fs.readFileSync(path.join(rig.dump, 'argv'), 'utf8').split('\n');
    const pluginA = argvA[argvA.indexOf('--plugin-dir') + 1] as string;
    assert.equal(fs.readFileSync(path.join(pluginA, 'job.md'), 'utf8'), rig.job.text);
    fs.writeFileSync(hold, '');
    await pendingA;
    assert.ok(!fs.readFileSync(path.join(rig.dump, 'stdin'), 'utf8').includes('VERSION TWO'));
    assert.ok(fs.readFileSync(path.join(dumpB, 'stdin'), 'utf8').includes('VERSION TWO second'));
    await sweepRunFiles();
  });

  it('fails the run before any agent starts when the run settings are invalid', async () => {
    const rig = await makeRunRig();
    const report = await rig
      .launcher({ lines: fixtureLines('success') }, { nodePath: 'relative/node' })
      .run({ task: rig.task, job: rig.job });
    assert.equal(report?.outcome, 'failed');
    assert.match(report?.detail ?? '', /^The run could not start: /);
    assert.equal(fs.existsSync(path.join(rig.dump, 'argv')), false);
    const task = rig.store.tasks.get(rig.task.handle);
    assert.equal(task.status, 'needs feedback');
    assert.match(task.notes, /The run could not start: /);
    assert.equal(rig.store.runs.forTask(rig.task.handle)[0]?.outcome, 'failed');
    assert.equal(rig.folders.lease(rig.task.handle).handle, rig.task.handle);
  });

  it('fails the run before any agent starts when the MCP command is relative', async () => {
    const rig = await makeRunRig();
    const report = await rig
      .launcher({ lines: fixtureLines('success') }, { mcpLaunch: { command: 'echo', args: [] } })
      .run({ task: rig.task, job: rig.job });
    assert.equal(report?.outcome, 'failed');
    assert.equal(fs.existsSync(path.join(rig.dump, 'argv')), false);
  });

  it('revokes the binding and removes the run files and snapshot afterwards', async () => {
    const rig = await makeRunRig();
    await rig.launcher({ lines: fixtureLines('success') }).run({ task: rig.task, job: rig.job });
    const argvText = fs.readFileSync(path.join(rig.dump, 'argv'), 'utf8');
    const mcpPath = argvText.split('\n')[argvText.split('\n').indexOf('--mcp-config') + 1] as string;
    assert.equal(fs.existsSync(mcpPath), false);
    assert.equal(fs.existsSync(runFilesRoot()) ? fs.readdirSync(runFilesRoot()).length : 0, 0);
  });

  it('uses the usage-limit outcome for a rejected rate limit event with exit code 1', async () => {
    const rig = await makeRunRig();
    const report = await rig
      .launcher({ lines: fixtureLines('rate-limited'), exitCode: 1 })
      .run({ task: rig.task, job: rig.job });
    assert.equal(report?.outcome, 'usage_limit');
    assert.equal(report?.usageLimit?.resetsAt?.getTime(), 1797209400 * 1000);
    assert.notEqual(rig.store.tasks.get(rig.task.handle).status, 'needs feedback');
  });

  it('fails an auth failure that exits 1 without a usage limit', async () => {
    const rig = await makeRunRig();
    const report = await rig
      .launcher({ lines: [...fixtureLines('init-ok'), fixtureLines('auth-failure')[1] as string], exitCode: 1 })
      .run({ task: rig.task, job: rig.job });
    assert.equal(report?.outcome, 'failed');
    assert.equal(report?.usageLimit, null);
  });

  it('records a budget stop', async () => {
    const rig = await makeRunRig();
    const report = await rig
      .launcher({ lines: fixtureLines('budget'), exitCode: 1 })
      .run({ task: rig.task, job: rig.job });
    assert.equal(report?.outcome, 'budget_cap');
    assert.equal(report?.costUsd, 5.03);
  });

  it('rejects a task of another job than the job file', async () => {
    const rig = await makeRunRig();
    await assert.rejects(
      rig.launcher({ lines: [] }).run({ task: rig.task, job: { ...rig.job, key: 'reviews' } }),
      /job file is reviews/,
    );
  });

  it('removes leftover run folders and snapshots with the sweep', async () => {
    const rig = await makeRunRig();
    for (const root of [runFilesRoot(), snapshotsRoot()]) {
      const leftover = path.join(root, 'tk_old-20260101000000-abcd');
      fs.mkdirSync(path.join(leftover, 'sub'), { recursive: true });
      fs.writeFileSync(path.join(leftover, 'sub', 'f'), 'x');
      fs.chmodSync(path.join(leftover, 'sub', 'f'), 0o444);
      fs.chmodSync(path.join(leftover, 'sub'), 0o555);
    }
    await sweepRunFiles();
    assert.deepEqual(fs.readdirSync(runFilesRoot()), []);
    assert.deepEqual(fs.readdirSync(snapshotsRoot()), []);
    assert.ok(rig.store);
  });

  it('sweeps cleanly when neither root exists', async () => {
    await makeRunRig();
    await assert.doesNotReject(sweepRunFiles());
  });

  it('fails cleanly when the init lists no plugins and the process has already exited', async () => {
    const rig = await makeRunRig();
    const report = await rig.launcher({ lines: fixtureLines('auth-failure') }).run({ task: rig.task, job: rig.job });
    assert.equal(report?.outcome, 'failed');
    assert.equal(rig.store.tasks.get(rig.task.handle).status, 'needs feedback');
  });
});
