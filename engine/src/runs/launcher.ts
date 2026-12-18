import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseMrRef } from '../actions/refs.js';
import { startProcess, type RunningProcess } from '../exec.js';
import { COMMON_PLACEHOLDERS, jobDefinition } from '../jobs/registry.js';
import { renderPrompt } from '../jobs/template.js';
import type { JobFile } from '../jobs/job-file.js';
import type { Logger } from '../log.js';
import { runFilesRoot, snapshotsRoot } from '../paths.js';
import { writeRunSettings } from '../permissions/run-settings.js';
import { repoFor, resolvedCheckout, type EngineSettingsFile } from '../settings/engine-settings.js';
import type { RunOutcome, Store, TaskRecord } from '../store/index.js';
import type { WorkFolders } from '../workspace/work-folders.js';
import { buildAgentEnv, buildMacPath, assertNoServiceToken } from './agent-env.js';
import type { RunBindings } from './bindings.js';
import { buildClaudeArgs } from './claude-args.js';
import { HostNotAllowedError, RunLaunchError } from './errors.js';
import { checkInit, type InitExpectation } from './init-check.js';
import { jobPluginName, removeSnapshot, snapshotJob } from './job-snapshot.js';
import { writeMcpConfig, type McpLaunch } from './mcp-config.js';
import { applyOutcome, decideOutcome, type OutcomeDecision, type RunEnd, type StopReason } from './outcome.js';
import { upgradeMarkersForLiveStart } from './live-markers.js';
import { MAC_REPORTING, promptValues } from './prompt.js';
import { StreamParser, type StreamSummary, type UsageLimitSignal } from './stream.js';

export const DEFAULT_RUN_TIMEOUT_MS = 90 * 60 * 1000;
const STOP_REASONS: readonly string[] = ['stop', 'cancelled', 'shutdown'];
const STDERR_LINES = 20;
const SAFE_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';

export interface LauncherDeps {
  store: Store;
  folders: WorkFolders;
  bindings: RunBindings;
  log: Logger;
  settings: () => EngineSettingsFile;
  claudeBin: string;
  mcpLaunch: McpLaunch;
  now?: () => Date;
  timeoutMs?: number;
  nodePath?: string;
  keepRunFiles?: boolean;
}

export interface RunExtras {
  readRoots?: readonly string[];
  plugins?: readonly { dir: string; name: string; skills: readonly string[] }[];
  values?: Readonly<Record<string, string>>;
  promptValues?: Readonly<Record<string, string>>;
  pathDirs?: readonly string[];
  env?: Readonly<Record<string, string>>;
  model?: string;
  budgetUsd?: number;
}

export interface MacRunRequest {
  task: TaskRecord;
  job: JobFile;
  isRetry?: boolean;
  signal?: AbortSignal;
  extras?: RunExtras;
}

export interface RunReport {
  runId: number;
  outcome: RunOutcome;
  detail: string | null;
  costUsd: number | null;
  sessionId: string | null;
  usageLimit: UsageLimitSignal | null;
  permissionDenials: unknown[];
  finishNotes?: string | null;
}

function stamp(d: Date): string {
  return d.toISOString().replace(/[-:T]/g, '').replace(/\..*$/, '');
}

function emptySummary(): StreamSummary {
  return { init: null, result: null, sessionId: null, usageLimit: null, badLines: 0, firstBadLine: null };
}

export class MacRunLauncher {
  constructor(private readonly deps: LauncherDeps) {}

  async run(req: MacRunRequest): Promise<RunReport | null> {
    const { task, job } = req;
    const { store, folders, bindings, log } = this.deps;
    const now = this.deps.now ?? ((): Date => new Date());
    const host = jobDefinition(task.job).hosts.mac;
    if (!host) throw new HostNotAllowedError(task.job, 'mac');
    if (job.key !== task.job) throw new RunLaunchError(`The job file is ${job.key}, and the task is for ${task.job}.`);
    const values = promptValues(task);
    const mr = parseMrRef(task.ref);
    const runKey = `${task.handle}-${stamp(now())}-${randomBytes(2).toString('hex')}`;
    const snapshotDir = path.join(snapshotsRoot(), runKey);
    const filesDir = path.join(runFilesRoot(), runKey);
    const lease = folders.lease(task.handle);
    let token: string | null = null;
    try {
      const folder = await folders.prepareFor(task.handle, mr, {
        expectedHeadSha: values['head_sha'],
        signal: req.signal,
      });
      const settings = this.deps.settings();
      const snap = await snapshotJob(job, resolvedCheckout(settings), snapshotDir);
      const run = store.runs.start({
        task: task.handle,
        host: 'mac',
        folder: folder.path,
        job_commit: snap.commit,
        job_folder_dirty: snap.dirty,
        is_retry: req.isRetry ?? false,
        run_key: runKey,
      });
      upgradeMarkersForLiveStart(store, job, task);
      const binding = bindings.issue({
        task: task.handle,
        runId: run.id,
        job: task.job,
        runMode: job.settings.mode,
      });
      token = binding.token;
      const running: { proc?: RunningProcess } = {};
      let initProblems: string[] | null = null;
      const tail: string[] = [];
      const extras = req.extras ?? {};
      const timeoutMs = this.deps.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
      const expectation: InitExpectation = {
        plugins: [{ name: jobPluginName(job.key), skills: snap.skills }, ...(extras.plugins ?? [])],
        mcpServers: ['friday'],
        cwd: folder.path,
      };
      const parser = new StreamParser({
        now,
        log,
        onInit: (init) => {
          if (init.sessionId) store.runs.setSession(run.id, init.sessionId);
          initProblems = checkInit(init, expectation);
          if (initProblems.length > 0) running.proc?.stop();
        },
      });

      let prompt: string;
      let args: string[];
      let env: Record<string, string>;
      try {
        const written = await writeRunSettings(
          {
            profile: host.profile,
            commandLines: host.commandLines,
            workDir: folder.path,
            readRoots: [snap.dir, ...(extras.readRoots ?? [])],
            values: {
              ...values,
              task_ref: task.ref,
              job_dir: snap.dir,
              ...(mr ? { project: mr.project, mr_iid: String(mr.iid) } : {}),
              ...extras.values,
            },
            home: os.homedir(),
            defaultBranch: mr ? repoFor(settings, mr.project).default_branch : 'master',
          },
          path.join(filesDir, 'settings'),
          this.deps.nodePath === undefined ? {} : { nodePath: this.deps.nodePath },
        );
        const mcpPath = path.join(filesDir, 'mcp.json');
        await writeMcpConfig(mcpPath, this.deps.mcpLaunch, binding.token);
        const extraPrompt = extras.promptValues ?? {};
        const reserved = new Set([
          ...Object.keys(values),
          ...COMMON_PLACEHOLDERS.map((p) => p.name),
          ...Object.keys(jobDefinition(job.key).options),
        ]);
        for (const key of Object.keys(extraPrompt)) {
          if (reserved.has(key))
            throw new RunLaunchError(`The prompt value ${key} is already set by Friday or the task.`);
        }
        prompt = `${renderPrompt({
          job,
          taskName: task.name,
          taskRef: task.ref,
          mode: job.settings.mode,
          jobDir: snap.dir,
          values: { ...values, ...extraPrompt },
        })}\n\n${MAC_REPORTING}`;
        env = buildAgentEnv({
          host: 'mac',
          home: os.homedir(),
          user: os.userInfo().username,
          path: buildMacPath(path.dirname(this.deps.claudeBin), extras.pathDirs ?? [], SAFE_PATH),
          tmpdir: os.tmpdir(),
          extraEnv: { ...extras.env, FRIDAY_RUN: runKey },
        });
        assertNoServiceToken(env);
        args = buildClaudeArgs({
          settingsPath: written.settingsPath,
          mcpConfigPath: mcpPath,
          pluginDirs: [snap.dir, ...(extras.plugins ?? []).map((p) => p.dir)],
          model: extras.model ?? job.settings.model,
          budgetUsd: extras.budgetUsd ?? job.settings.budget_usd,
          sessionName: `friday-${task.job}-${task.handle.replace(/_/g, '-')}`,
        });
      } catch (e) {
        return this.failedToStart(run.id, task.handle, e);
      }

      const proc = startProcess(this.deps.claudeBin, args, {
        cwd: folder.path,
        env,
        input: prompt,
        timeoutMs,
        signal: req.signal,
        onStdoutLine: (line) => {
          parser.push(line);
        },
        onStderrLine: (line) => {
          tail.push(line);
          if (tail.length > STDERR_LINES) tail.shift();
        },
      });
      running.proc = proc;
      if (proc.pid !== undefined) store.runs.setProcess(run.id, proc.pid);
      const exec = await proc.result;
      const reason: unknown = req.signal?.reason;
      const stopReason: StopReason | null = exec.aborted
        ? typeof reason === 'string' && STOP_REASONS.includes(reason)
          ? (reason as StopReason)
          : 'stop'
        : null;
      if (stopReason === 'shutdown') return null;
      const revoked = bindings.revoke(binding.token);
      token = null;
      const end: RunEnd = {
        exec,
        summary: parser.summary(),
        reported: revoked?.reported ?? false,
        initProblems,
        stopReason,
        budgetUsd: extras.budgetUsd ?? job.settings.budget_usd,
        timeoutMs,
        stderrTail: tail.join('\n').slice(-500),
      };
      const decision = decideOutcome(end);
      try {
        applyOutcome(store, task.handle, run.id, end, decision);
      } catch (e) {
        log.error('could not record the end of a run', { run: run.id, error: String(e) });
        throw e;
      }
      return { ...this.report(run.id, end, decision), finishNotes: revoked?.finishNotes ?? null };
    } finally {
      if (token !== null) bindings.revoke(token);
      lease.release();
      if (!this.deps.keepRunFiles) {
        await fs.rm(filesDir, { recursive: true, force: true });
        await removeSnapshot(snapshotDir);
      }
    }
  }

  private report(runId: number, end: RunEnd, d: OutcomeDecision): RunReport {
    return {
      runId,
      outcome: d.outcome,
      detail: d.detail,
      costUsd: end.summary.result?.costUsd ?? null,
      sessionId: end.summary.sessionId,
      usageLimit: end.summary.usageLimit,
      permissionDenials: end.summary.result?.permissionDenials ?? [],
    };
  }

  private failedToStart(runId: number, handle: string, err: unknown): RunReport {
    const message = (err instanceof Error ? err.message : String(err)).replace(/\.+$/, '');
    const note = `The run could not start: ${message}.`;
    const decision: OutcomeDecision = { outcome: 'failed', detail: note, taskNote: note, taskAction: 'escalate' };
    const end: RunEnd = {
      exec: {
        code: 0,
        signal: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        aborted: false,
        overflowed: false,
      },
      summary: emptySummary(),
      reported: false,
      initProblems: null,
      stopReason: null,
      budgetUsd: 0,
      timeoutMs: 0,
      stderrTail: '',
    };
    this.deps.log.error('run could not start', { run: runId, error: message });
    applyOutcome(this.deps.store, handle, runId, end, decision);
    return this.report(runId, end, decision);
  }
}

export async function sweepRunFiles(): Promise<void> {
  for (const root of [runFilesRoot(), snapshotsRoot()]) {
    const entries = await fs.readdir(root).catch(() => [] as string[]);
    for (const entry of entries) await removeSnapshot(path.join(root, entry));
  }
}
