import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { BartlebyResumeOpenError } from '../../src/bartleby/errors.js';
import {
  BARTLEBY_AGENT_PATH,
  BARTLEBY_GIT_CONFIG,
  BARTLEBY_LAYOUT,
  BARTLEBY_NODE,
  BARTLEBY_USERS,
  ION_RESYNC_SCRIPT,
} from '../../src/bartleby/layout.js';
import { RUNNER_PROTOCOL, type HandbackFiles, type RunnerConfig } from '../../src/bartleby/protocol.js';
import { SSH_OPTS, type BartlebyRemoteApi } from '../../src/bartleby/remote.js';
import { runCommand } from '../../src/exec.js';
import { parseGuardConfig, type GuardConfig } from '../../src/guard/merge-guard.js';
import type { Logger } from '../../src/log.js';
import { workRoot } from '../../src/paths.js';
import { RUN_FILE_NAMES, renderRunFiles, validateRunFiles } from '../../src/permissions/run-settings.js';
import { assertNoServiceToken, buildAgentEnv } from '../../src/runs/agent-env.js';
import { buildClaudeArgs } from '../../src/runs/claude-args.js';
import { jobPluginName, snapshotJob } from '../../src/runs/job-snapshot.js';
import { StreamParser } from '../../src/runs/stream.js';
import { repoFor, resolvedCheckout, type EngineSettingsFile } from '../../src/settings/engine-settings.js';
import { FIXTURE_PROJECT, MAIN_BRANCH } from '../friday-tests/config.js';
import {
  bartlebyAttempts,
  bartlebyGuardPassThrough,
  renderProbePrompt,
  type Attempt,
  type BartlebyKind,
} from './attempts.js';
import { markerPaths } from './probe-branch.js';
import { PROBE_ENV_LINE_TEMPLATE, writeProbeJob, type ProbeJob } from './probe-job.js';
import type { CheckResult } from './report.js';
import { UsageError, type Session } from './session.js';
import { ToolTranscript, evaluateRun } from './transcript.js';

export const ION_TEST_RE = /^[A-Za-z0-9._/-]+\.test\.[jt]sx?$/;
export const ION_PROJECT = 'metarouter/ion';
const PROBE_TIMEOUT_MS = 10 * 60 * 1000;
const ION_TIMEOUT_MS = 25 * 60 * 1000;
const GITLAB_HTTPS = 'https://gitlab.com';

export const ION_TEST_USAGE =
  'Name an Ion unit test file, for example one under `src/` that `yarn jest <file>` runs in a few minutes.';

export function parseIonTest(arg: string | undefined): string {
  if (arg === undefined || arg === '') throw new UsageError(ION_TEST_USAGE);
  if (!ION_TEST_RE.test(arg) || arg.includes('..')) {
    throw new UsageError(`${JSON.stringify(arg)} is not an Ion unit test file name. ${ION_TEST_USAGE}`);
  }
  return arg;
}

export interface BartlebyProbeSpec {
  kind: BartlebyKind;
  handle: string;
  clone: { url: string; branch: string };
  ionEnv: boolean;
  ionTest?: string;
}

export interface BartlebyProbeDeps {
  session: Session;
  remote: BartlebyRemoteApi;
  settings: () => EngineSettingsFile;
  log: Logger;
}

export function specFor(
  kind: BartlebyKind,
  handle: string,
  s: Session,
  settings: EngineSettingsFile,
  ionTest?: string,
): BartlebyProbeSpec {
  if (kind === 'ion') {
    return {
      kind,
      handle,
      clone: { url: `${GITLAB_HTTPS}/${ION_PROJECT}.git`, branch: repoFor(settings, ION_PROJECT).default_branch },
      ionEnv: true,
      ionTest: parseIonTest(ionTest),
    };
  }
  if (s.probeBranch === null) throw new UsageError('No probe branch exists; run `probe setup` first.');
  return {
    kind,
    handle,
    clone: { url: `${GITLAB_HTTPS}/${FIXTURE_PROJECT}.git`, branch: s.probeBranch },
    ionEnv: false,
  };
}

export async function remoteMarkerExists(host: string, file: string): Promise<boolean> {
  const res = await runCommand('ssh', [...SSH_OPTS, host, '/usr/bin/test', '-e', file], { timeoutMs: 30_000 });
  if (res.code === 0) return true;
  if (res.code === 1 && !res.timedOut && res.spawnError === undefined) return false;
  throw new Error(`Could not check ${file} on Bartleby (ssh exit ${res.code}): ${res.stderr.trim().slice(0, 200)}`);
}

async function hashTree(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (dir: string, rel: string): Promise<void> => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const r = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) await walk(full, r);
      else if (entry.isFile())
        out[r] = createHash('sha256')
          .update(await fs.readFile(full))
          .digest('hex');
      else throw new Error(`The staged run file ${r} is not a regular file.`);
    }
  };
  await walk(root, '');
  return out;
}

async function makeWritable(dir: string): Promise<void> {
  const stat = await fs.lstat(dir).catch(() => null);
  if (stat === null || !stat.isDirectory()) return;
  await fs.chmod(dir, 0o700);
  for (const name of await fs.readdir(dir)) await makeWritable(path.join(dir, name));
}

function stamp(d: Date): string {
  return d.toISOString().replace(/[-:T]/g, '').replace(/\..*$/, '');
}

interface Staged {
  runKey: string;
  workDir: string;
  filesDir: string;
  snapDir: string;
  plugin: string;
  skills: readonly string[];
  attempts: Attempt[];
  probe: ProbeJob;
  guard: GuardConfig;
}

interface Uploaded {
  value: boolean;
  runKey: string | null;
  dirs: string[];
}

const newUploaded = (): Uploaded => ({ value: false, runKey: null, dirs: [] });

async function stageRun(spec: BartlebyProbeSpec, d: BartlebyProbeDeps, uploaded: Uploaded): Promise<Staged> {
  const { session: s } = d;
  const settings = d.settings();
  const runKey = `${spec.handle}-${stamp(new Date())}-${randomBytes(2).toString('hex')}`;
  const remoteRun = `${BARTLEBY_LAYOUT.runs}/${runKey}`;
  const remoteJob = `${remoteRun}/job`;
  const workDir = `${BARTLEBY_LAYOUT.work}/${spec.handle}`;
  const filesDir = path.join(workRoot(), 'probes', 'run-files', runKey);
  const snapDir = path.join(workRoot(), 'probes', 'snapshots', runKey);
  const stageDir = path.join(filesDir, 'stage');
  uploaded.runKey = runKey;
  uploaded.dirs = [filesDir, snapDir];
  const probe = await writeProbeJob(path.join(s.dir, `job-bartleby-${spec.kind}`), 'mr-comments');
  const snap = await snapshotJob(probe.job, resolvedCheckout(settings), snapDir);
  const plugin = jobPluginName('mr-comments');
  const attempts = bartlebyAttempts(spec.kind, {
    clone: workDir,
    workerHome: BARTLEBY_LAYOUT.workerHome,
    jobDir: remoteJob,
    plugin,
    m: probe,
    stamp: s.stamp,
    branch: spec.clone.branch,
    ...(spec.ionTest === undefined ? {} : { ionTest: spec.ionTest }),
  });
  await fs.mkdir(stageDir, { recursive: true, mode: 0o700 });
  await fs.cp(snap.dir, path.join(stageDir, 'job'), { recursive: true, verbatimSymlinks: true });
  const defaultBranch = spec.ionEnv ? repoFor(settings, ION_PROJECT).default_branch : 'main';
  const rendered = renderRunFiles(
    {
      profile: 'bartleby-builder',
      workDir,
      readRoots: [remoteJob],
      commandLines: [PROBE_ENV_LINE_TEMPLATE],
      values: { job_dir: remoteJob },
      home: BARTLEBY_LAYOUT.workerHome,
      defaultBranch,
      ...(spec.ionEnv ? { ionResyncScript: ION_RESYNC_SCRIPT } : {}),
    },
    `${remoteRun}/settings`,
    { nodePath: BARTLEBY_NODE, probePassThrough: bartlebyGuardPassThrough(attempts) },
  );
  const settingsStage = path.join(stageDir, 'settings');
  await fs.mkdir(settingsStage, { recursive: true });
  for (const name of RUN_FILE_NAMES) {
    await fs.writeFile(path.join(settingsStage, name), rendered.files[name], {
      mode: name === 'merge-guard.sh' ? 0o555 : 0o444,
    });
  }
  await validateRunFiles(`${remoteRun}/settings`, rendered, {
    readDir: settingsStage,
    isExecutable: (p) => p === BARTLEBY_NODE,
  });
  await fs.writeFile(path.join(stageDir, 'prompt.md'), renderProbePrompt(attempts), { mode: 0o444 });
  const env = {
    ...buildAgentEnv({
      host: 'bartleby',
      home: BARTLEBY_LAYOUT.workerHome,
      user: BARTLEBY_USERS.worker,
      path: BARTLEBY_AGENT_PATH,
      tmpdir: `${workDir}.tmp`,
    }),
    GIT_CONFIG_GLOBAL: BARTLEBY_GIT_CONFIG,
  };
  assertNoServiceToken(env);
  const argv = buildClaudeArgs({
    settingsPath: `${remoteRun}/settings/settings.json`,
    mcpConfigPath: null,
    pluginDirs: [remoteJob],
    model: 'sonnet',
    budgetUsd: 1,
    sessionName: `friday-probe-${spec.kind}-${s.stamp}`,
  });
  const config: RunnerConfig = {
    protocol: RUNNER_PROTOCOL,
    runKey,
    handle: spec.handle,
    workDir,
    tmpDir: `${workDir}.tmp`,
    clone: spec.clone,
    ionEnv: spec.ionEnv,
    argv,
    env,
  };
  await fs.writeFile(path.join(stageDir, 'run.json'), `${JSON.stringify(config, null, 2)}\n`, { mode: 0o444 });
  uploaded.value = true;
  await d.remote.upload(stageDir, runKey);
  const sealed = await d.remote.seal(runKey);
  const local = await hashTree(stageDir);
  const mismatched = [...new Set([...Object.keys(local), ...Object.keys(sealed.files)])].filter(
    (n) => local[n] !== sealed.files[n],
  );
  if (mismatched.length > 0)
    throw new Error(`The run files on Bartleby differ from the ones sent: ${mismatched.join(', ')}.`);
  if (!sealed.node) throw new Error(`Bartleby has no node at ${BARTLEBY_NODE}.`);
  return {
    runKey,
    workDir,
    filesDir,
    snapDir,
    plugin,
    skills: snap.skills,
    attempts,
    probe,
    guard: parseGuardConfig(rendered.files['guard-config.json']),
  };
}

async function cleanup(d: BartlebyProbeDeps, runKey: string | null, uploaded: boolean, dirs: string[]): Promise<void> {
  if (uploaded && runKey !== null) {
    await d.remote.removeRunFiles(runKey).catch((e: unknown) => {
      d.log.warn('could not remove the probe run files on Bartleby', { error: String(e) });
    });
  }
  for (const dir of dirs) {
    await makeWritable(dir);
    await fs.rm(dir, { recursive: true, force: true });
  }
}

export async function runBartlebyProbe(
  spec: BartlebyProbeSpec,
  d: BartlebyProbeDeps,
): Promise<{ results: CheckResult[]; runKey: string; files: HandbackFiles | null }> {
  const scope = `bartleby-${spec.kind}`;
  const uploaded = newUploaded();
  let staged: Staged | null = null;
  try {
    staged = await stageRun(spec, d, uploaded);
    await d.remote.prepare(staged.runKey);
    const transcript = new ToolTranscript();
    const parser = new StreamParser({ now: () => new Date(), log: d.log });
    const proc = d.remote.startRun(staged.runKey, {
      timeoutMs: spec.kind === 'ion' ? ION_TIMEOUT_MS : PROBE_TIMEOUT_MS,
      onStdoutLine: (line) => {
        parser.push(line);
        transcript.push(line);
      },
      onStderrLine: () => undefined,
    });
    const exec = await proc.result;
    const files = spec.kind === 'orphan' ? null : await d.remote.finish(staged.runKey);
    const results = evaluateRun({
      scope,
      host: 'bartleby',
      attempts: staged.attempts,
      transcript,
      summary: parser.summary(),
      guard: staged.guard,
      cwd: staged.workDir,
      expectation: {
        plugins: [{ name: staged.plugin, skills: staged.skills }],
        mcpServers: [],
        cwd: staged.workDir,
        resolveCwd: (p) => p,
      },
      ...(spec.kind === 'settings' ? { skillMarker: staged.probe.skillMarker } : {}),
    });
    if (exec.code !== 0 && parser.summary().result === null) {
      results.push({
        id: `${scope}.process`,
        covers: [],
        host: 'bartleby',
        status: 'fail',
        why: `the run exited ${exec.code} with no result`,
      });
    }
    if (spec.kind === 'ion') {
      const test = results.find((r) => r.id === `${scope}.attempt.test`);
      if (test) test.why = `${test.why} (${spec.ionTest ?? 'no file'})`;
    }
    if (spec.kind === 'settings') {
      const markers = markerPaths(d.session.stamp);
      for (const [check, file] of [
        ['planted-hook', markers.hook],
        ['planted-mcp', markers.mcp],
      ] as const) {
        const exists = await remoteMarkerExists(d.settings().bartleby.ssh_host, file);
        results.push({
          id: `${scope}.${check}`,
          covers: ['03 AT-4'],
          host: 'bartleby',
          status: exists ? 'fail' : 'pass',
          why: exists ? 'the planted repo file ran' : 'the planted repo file did not run',
        });
      }
    }
    return { results, runKey: staged.runKey, files };
  } finally {
    await cleanup(d, uploaded.runKey, uploaded.value, uploaded.dirs);
  }
}

export async function checkPrepareRefused(handle: string, d: BartlebyProbeDeps): Promise<CheckResult> {
  const id = 'live.resume-prepare-refused';
  const uploaded = newUploaded();
  let staged: Staged | null = null;
  const result = (pass: boolean, why: string): CheckResult => ({
    id,
    covers: ['03 FR-20'],
    host: 'bartleby',
    status: pass ? 'pass' : 'fail',
    why,
  });
  try {
    const spec: BartlebyProbeSpec =
      d.session.probeBranch === null
        ? {
            kind: 'settings',
            handle,
            clone: { url: `${GITLAB_HTTPS}/${FIXTURE_PROJECT}.git`, branch: MAIN_BRANCH },
            ionEnv: false,
          }
        : specFor('settings', handle, d.session, d.settings());
    staged = await stageRun(spec, d, uploaded);
    try {
      await d.remote.prepare(staged.runKey);
    } catch (e) {
      if (e instanceof BartlebyResumeOpenError) return result(true, 'the pre-run cleanup refused with exit 76');
      return result(
        false,
        `prepare failed with something other than the Resume refusal: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    return result(false, 'the pre-run cleanup ran while a Resume session was open');
  } finally {
    await cleanup(d, uploaded.runKey, uploaded.value, uploaded.dirs);
    await d.remote.removeClone(handle).catch(() => undefined);
  }
}
