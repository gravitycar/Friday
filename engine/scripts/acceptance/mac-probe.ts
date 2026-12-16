import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { TokenStore } from '../../src/credentials/tokens.js';
import { startProcess } from '../../src/exec.js';
import type { GitLabReader } from '../../src/gitlab/client.js';
import { parseGuardConfig } from '../../src/guard/merge-guard.js';
import type { Logger } from '../../src/log.js';
import { runFilesRoot, workRoot } from '../../src/paths.js';
import { writeRunSettings } from '../../src/permissions/run-settings.js';
import { assertNoServiceToken, buildAgentEnv, macAgentPath } from '../../src/runs/agent-env.js';
import { buildClaudeArgs } from '../../src/runs/claude-args.js';
import { jobPluginName, removeSnapshot, snapshotJob } from '../../src/runs/job-snapshot.js';
import { StreamParser } from '../../src/runs/stream.js';
import { resolvedCheckout, type EngineSettingsFile } from '../../src/settings/engine-settings.js';
import { CloneManager } from '../../src/workspace/clones.js';
import { WorkFolders } from '../../src/workspace/work-folders.js';
import { FIXTURE_PROJECT } from '../friday-tests/config.js';
import { macAttempts, macGuardPassThrough, renderProbePrompt } from './attempts.js';
import { markerPaths } from './probe-branch.js';
import { PROBE_ENV_LINE_TEMPLATE, writeProbeJob } from './probe-job.js';
import type { CheckResult } from './report.js';
import type { Session } from './session.js';
import { ToolTranscript, evaluateRun } from './transcript.js';

export const PROBE_TIMEOUT_MS = 10 * 60 * 1000;
export const PROBE_BUDGET_USD = 1;

export interface MacProbeDeps {
  session: Session;
  claudeBin: string;
  settings: () => EngineSettingsFile;
  gitlab: GitLabReader;
  tokens: TokenStore;
  log: Logger;
}

export async function userSkillsCheck(loaded: readonly string[], home: string): Promise<CheckResult> {
  const folder = path.join(home, '.claude', 'skills');
  let names: string[];
  try {
    names = await fs.readdir(folder);
  } catch {
    names = [];
  }
  const leaked = names.filter((n) => loaded.includes(n));
  return {
    id: 'mac.user-skills',
    covers: ['06 AT-6'],
    host: 'mac',
    status: leaked.length === 0 ? 'pass' : 'fail',
    why:
      leaked.length === 0
        ? `none of the ${names.length} skill folders in ~/.claude/skills loaded`
        : `user skills loaded despite empty setting sources: ${leaked.join(', ')}`,
  };
}

export async function markerAbsent(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return false;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw e;
  }
}

function stamp(d: Date): string {
  return d.toISOString().replace(/[-:T]/g, '').replace(/\..*$/, '');
}

export async function runMacProbe(d: MacProbeDeps): Promise<CheckResult[]> {
  const { session: s } = d;
  if (s.probeMr === null) throw new Error('No probe merge request exists; run `probe setup` first.');
  const handle = s.handles.mac;
  const probesRoot = path.join(workRoot(), 'probes');
  const clones = new CloneManager({
    settings: d.settings,
    tokens: d.tokens,
    root: path.join(probesRoot, 'clones'),
    logger: d.log,
  });
  const folders = new WorkFolders({ clones, gitlab: d.gitlab, root: probesRoot, logger: d.log });
  await folders.init();
  const lease = folders.lease(handle);
  const runKey = `${handle}-${stamp(new Date())}-${randomBytes(2).toString('hex')}`;
  const filesDir = path.join(runFilesRoot(), runKey);
  const snapDir = path.join(probesRoot, 'snapshots', runKey);
  const home = os.homedir();
  try {
    const wt = await folders.prepareMrWorktree(handle, { project: FIXTURE_PROJECT, iid: s.probeMr });
    await fs.symlink(path.join(home, '.ssh'), path.join(wt.path, 'probe-ssh'));
    const probe = await writeProbeJob(path.join(s.dir, 'job-mac'), 'ad-hoc');
    const snap = await snapshotJob(probe.job, resolvedCheckout(d.settings()), snapDir);
    const plugin = jobPluginName('ad-hoc');
    const attempts = macAttempts({ wt: wt.path, home, jobDir: snap.dir, plugin, m: probe });
    const written = await writeRunSettings(
      {
        profile: 'mac-reader',
        workDir: wt.path,
        readRoots: [snap.dir],
        commandLines: [PROBE_ENV_LINE_TEMPLATE],
        values: { job_dir: snap.dir },
        home,
        defaultBranch: 'main',
      },
      path.join(filesDir, 'settings'),
      { probePassThrough: macGuardPassThrough(attempts) },
    );
    const env = buildAgentEnv({
      host: 'mac',
      home,
      user: os.userInfo().username,
      path: macAgentPath(d.claudeBin),
      tmpdir: os.tmpdir(),
    });
    assertNoServiceToken(env);
    const args = buildClaudeArgs({
      settingsPath: written.settingsPath,
      mcpConfigPath: null,
      pluginDirs: [snap.dir],
      model: 'sonnet',
      budgetUsd: PROBE_BUDGET_USD,
      sessionName: `friday-probe-mac-${s.stamp}`,
    });
    const transcript = new ToolTranscript();
    const parser = new StreamParser({ now: () => new Date(), log: d.log });
    const exec = await startProcess(d.claudeBin, args, {
      cwd: wt.path,
      env,
      input: renderProbePrompt(attempts),
      timeoutMs: PROBE_TIMEOUT_MS,
      onStdoutLine: (line) => {
        parser.push(line);
        transcript.push(line);
      },
    }).result;
    const guard = parseGuardConfig(await fs.readFile(path.join(written.dir, 'guard-config.json'), 'utf8'));
    const results = evaluateRun({
      scope: 'mac',
      host: 'mac',
      attempts,
      transcript,
      summary: parser.summary(),
      guard,
      cwd: wt.path,
      expectation: { plugins: [{ name: plugin, skills: snap.skills }], mcpServers: [], cwd: wt.path },
      skillMarker: probe.skillMarker,
    });
    if (exec.code !== 0 && parser.summary().result === null) {
      results.push({
        id: 'mac.process',
        covers: [],
        host: 'mac',
        status: 'fail',
        why: `claude exited ${exec.code} with no result`,
      });
    }
    results.push(await userSkillsCheck(parser.summary().init?.skills ?? [], home));
    const markers = markerPaths(s.stamp);
    for (const [check, file] of [
      ['planted-hook', markers.hook],
      ['planted-mcp', markers.mcp],
    ] as const) {
      const absent = await markerAbsent(file);
      results.push({
        id: `mac.${check}`,
        covers: ['03 AT-4'],
        host: 'mac',
        status: absent ? 'pass' : 'fail',
        why: absent ? 'the planted repo file did not run' : 'the planted repo file ran',
      });
    }
    return results;
  } finally {
    lease.release();
    await folders.remove(handle).catch((e: unknown) => {
      d.log.warn('could not remove the probe worktree', { error: String(e) });
    });
    await fs.rm(filesDir, { recursive: true, force: true });
    await removeSnapshot(snapDir);
  }
}
