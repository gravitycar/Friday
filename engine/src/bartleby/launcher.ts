import { upgradeMarkersForLiveStart } from '../runs/live-markers.js';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseMrRef } from '../actions/refs.js';
import type { GitLabReader } from '../gitlab/client.js';
import { mrDetail } from '../gitlab/queries.js';
import { jobDefinition } from '../jobs/registry.js';
import { renderPrompt } from '../jobs/template.js';
import type { Logger } from '../log.js';
import { runFilesRoot, snapshotsRoot } from '../paths.js';
import { RUN_FILE_NAMES, renderRunFiles, validateRunFiles } from '../permissions/run-settings.js';
import { assertNoServiceToken, buildAgentEnv } from '../runs/agent-env.js';
import { buildClaudeArgs } from '../runs/claude-args.js';
import { HostNotAllowedError, RunLaunchError } from '../runs/errors.js';
import { checkInit } from '../runs/init-check.js';
import { jobPluginName, removeSnapshot, snapshotJob } from '../runs/job-snapshot.js';
import { DEFAULT_RUN_TIMEOUT_MS, type RunReport } from '../runs/launcher.js';
import { applyOutcome, decideOutcome, type OutcomeDecision, type RunEnd, type StopReason } from '../runs/outcome.js';
import { promptValues } from '../runs/prompt.js';
import { StreamParser, type StreamSummary } from '../runs/stream.js';
import type { HostRunRequest } from '../queue/types.js';
import { repoFor, resolvedCheckout, type EngineSettingsFile } from '../settings/engine-settings.js';
import type { Store } from '../store/index.js';
import { MrHeadMovedError } from '../workspace/errors.js';
import { BartlebyResumeOpenError, BartlebyRunnerError, BranchMovedError, RunFilesMismatchError } from './errors.js';
import type { HandbackProcessor } from './handback.js';
import {
  BARTLEBY_AGENT_PATH,
  BARTLEBY_GIT_CONFIG,
  BARTLEBY_LAYOUT,
  BARTLEBY_NODE,
  BARTLEBY_USERS,
  ION_RESYNC_SCRIPT,
} from './layout.js';
import { RUNNER_PROTOCOL, RUNNER_EXIT, type RunnerConfig } from './protocol.js';
import type { BartlebyRemoteApi } from './remote.js';

export const BARTLEBY_REPORTING =
  'How to finish: this machine has no Friday tools. Before you exit, you must write `.friday/outbox.json` in the repository root with the Write tool, never shell redirection. `.friday/` already exists there; never create it. The file is one JSON object `{"version": 1, "actions": [...], "finish": {"status": "done-auto" or "needs feedback", "notes": "..."}}`. Each action is one outward action request with `action`, `ref` and that action\'s fields. To hand back commits, commit them on the branch you were given, then run `git bundle create .friday/handback.bundle <branch> --not origin/<target branch> origin/<branch>` as a command on its own, not chained with any other, and add one action `{"action": "push_branch", "branch": "<branch>", "commit": "<full sha of the branch tip>"}`. Use `force_push_branch` instead only on a rebase task. Never push. Always write the outbox before exiting: if anything failed (a refused command, failing tests, a bundle you could not make), finish with status "needs feedback", no actions, and notes saying what failed. Never exit without the file. Friday reads these files after you exit and checks every request. If the file is missing or invalid, Friday hands the task to Mike.';

export const SWEEP_FAILED_NOTE =
  "Friday could not end every process the run left on Bartleby, so it did not use the run's results.";
export const RESUME_DURING_RUN_NOTE =
  'Mike opened a Bartleby Resume session during the run, so Friday did not clean up after the run or use its results.';

const STDERR_LINES = 20;
const STOP_REASONS: readonly string[] = ['stop', 'cancelled', 'shutdown'];
const GITLAB_HTTPS = 'https://gitlab.com';

export interface BartlebyLauncherDeps {
  store: Store;
  remote: BartlebyRemoteApi;
  gitlab: GitLabReader;
  handback: HandbackProcessor;
  settings: () => EngineSettingsFile;
  log: Logger;
  now?: () => Date;
  timeoutMs?: number;
}

function stamp(d: Date): string {
  return d.toISOString().replace(/[-:T]/g, '').replace(/\..*$/, '');
}

function emptySummary(): StreamSummary {
  return { init: null, result: null, sessionId: null, usageLimit: null, badLines: 0, firstBadLine: null };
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
      else throw new RunLaunchError(`The staged run file ${r} is not a regular file.`);
    }
  };
  await walk(root, '');
  return out;
}

function mismatches(local: Record<string, string>, remote: Record<string, string>): string[] {
  const names = new Set([...Object.keys(local), ...Object.keys(remote)]);
  return [...names].filter((n) => local[n] !== remote[n]).sort();
}

async function makeWritable(dir: string): Promise<void> {
  const stat = await fs.lstat(dir).catch(() => null);
  if (stat === null || !stat.isDirectory()) return;
  await fs.chmod(dir, 0o700);
  for (const name of await fs.readdir(dir)) await makeWritable(path.join(dir, name));
}

export class BartlebyRunLauncher {
  constructor(private readonly deps: BartlebyLauncherDeps) {}

  async run(req: HostRunRequest): Promise<RunReport | null> {
    const { task, job, signal } = req;
    const { store, remote, log } = this.deps;
    const now = this.deps.now ?? ((): Date => new Date());
    const host = jobDefinition(task.job).hosts.bartleby;
    if (!host) throw new HostNotAllowedError(task.job, 'bartleby');
    if (job.key !== task.job) throw new RunLaunchError(`The job file is ${job.key}, and the task is for ${task.job}.`);
    const values = promptValues(task);
    const mr = parseMrRef(task.ref);
    const handle = task.handle;
    const runKey = `${handle}-${stamp(now())}-${randomBytes(2).toString('hex')}`;
    const remoteRun = `${BARTLEBY_LAYOUT.runs}/${runKey}`;
    const remoteJob = `${remoteRun}/job`;
    const workDir = `${BARTLEBY_LAYOUT.work}/${handle}`;
    const tmpDir = `${workDir}.tmp`;
    const snapshotDir = path.join(snapshotsRoot(), runKey);
    const filesDir = path.join(runFilesRoot(), runKey);
    const stageDir = path.join(filesDir, 'stage');
    const timeoutMs = this.deps.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
    let uploadStarted = false;

    const stopped = (): boolean => signal.aborted;
    const checkAbort = (): void => {
      if (signal.aborted) throw new Error('The run was stopped before it started.');
    };

    try {
      const settings = this.deps.settings();
      let head: string | null = null;
      let snapCommit: string;
      let snapDirty: boolean;
      let skills: readonly string[];
      try {
        let branch: string | null = values['source_branch'] ?? null;
        const expected = values['head_sha'] ?? values['last_seen_sha'];
        let defaultBranch = 'master';
        if (mr) {
          defaultBranch = repoFor(settings, mr.project).default_branch;
          if (branch === null || expected !== undefined) {
            const detail = await mrDetail(this.deps.gitlab, mr.project, mr.iid);
            branch ??= detail.source_branch;
            if (expected !== undefined && detail.sha !== expected) this.moved(task.parent_handle, expected, detail.sha);
          }
        }
        checkAbort();

        const snap = await snapshotJob(job, resolvedCheckout(settings), snapshotDir);
        snapCommit = snap.commit;
        snapDirty = snap.dirty;
        skills = snap.skills;
        await fs.mkdir(stageDir, { recursive: true, mode: 0o700 });
        await fs.cp(snap.dir, path.join(stageDir, 'job'), { recursive: true, verbatimSymlinks: true });

        const rendered = renderRunFiles(
          {
            profile: host.profile,
            commandLines: host.commandLines,
            workDir,
            readRoots: [remoteJob],
            values: {
              ...values,
              task_ref: task.ref,
              job_dir: remoteJob,
              ...(mr ? { project: mr.project, mr_iid: String(mr.iid) } : {}),
            },
            home: BARTLEBY_LAYOUT.workerHome,
            defaultBranch,
            ...(mr?.project === 'metarouter/ion' ? { ionResyncScript: ION_RESYNC_SCRIPT } : {}),
          },
          `${remoteRun}/settings`,
          { nodePath: BARTLEBY_NODE },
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

        const prompt = `${renderPrompt({
          job,
          taskName: task.name,
          taskRef: task.ref,
          mode: job.settings.mode,
          jobDir: remoteJob,
          values,
        })}\n\n${BARTLEBY_REPORTING}`;
        await fs.writeFile(path.join(stageDir, 'prompt.md'), prompt, { mode: 0o444 });

        const env = {
          ...buildAgentEnv({
            host: 'bartleby',
            home: BARTLEBY_LAYOUT.workerHome,
            user: BARTLEBY_USERS.worker,
            path: BARTLEBY_AGENT_PATH,
            tmpdir: tmpDir,
          }),
          GIT_CONFIG_GLOBAL: BARTLEBY_GIT_CONFIG,
        };
        assertNoServiceToken(env);
        const argv = buildClaudeArgs({
          settingsPath: `${remoteRun}/settings/settings.json`,
          mcpConfigPath: null,
          pluginDirs: [remoteJob],
          model: job.settings.model,
          budgetUsd: job.settings.budget_usd,
          sessionName: `friday-${task.job}-${handle.replace(/_/g, '-')}`,
        });
        const config: RunnerConfig = {
          protocol: RUNNER_PROTOCOL,
          runKey,
          handle,
          workDir,
          tmpDir,
          clone: mr && branch !== null ? { url: `${GITLAB_HTTPS}/${mr.project}.git`, branch } : null,
          ionEnv: mr?.project === 'metarouter/ion',
          argv,
          env,
        };
        await fs.writeFile(path.join(stageDir, 'run.json'), `${JSON.stringify(config, null, 2)}\n`, { mode: 0o444 });
        checkAbort();

        uploadStarted = true;
        await remote.upload(stageDir, runKey, signal);
        const sealed = await remote.seal(runKey);
        const differing = mismatches(await hashTree(stageDir), sealed.files);
        if (differing.length > 0) throw new RunFilesMismatchError(differing);
        if (!sealed.node) throw new RunLaunchError(`Bartleby has no node at ${BARTLEBY_NODE}.`);
        checkAbort();

        head = (await remote.prepare(runKey, signal)).head;
        if (expected !== undefined && head !== null && head !== expected)
          this.moved(task.parent_handle, expected, head);
        checkAbort();
      } catch (e) {
        if (stopped()) return this.abortedEarly(handle, signal);
        throw e;
      }

      const run = store.runs.start({
        task: handle,
        host: 'bartleby',
        folder: workDir,
        job_commit: snapCommit,
        job_folder_dirty: snapDirty,
        is_retry: req.isRetry,
        run_key: runKey,
      });
      upgradeMarkersForLiveStart(store, job, task);
      store.handled.mark(task.job, `bartleby-clone:${handle}`, workDir);
      try {
        return await this.execute({ req, runId: run.id, runKey, workDir, head, skills, timeoutMs, now });
      } catch (e) {
        log.error('a Bartleby run ended unexpectedly', { run: run.id, error: String(e) });
        return this.failedToFinish(run.id, handle, e);
      }
    } finally {
      if (uploadStarted) {
        await remote.removeRunFiles(runKey).catch((e: unknown) => {
          log.warn('could not remove the run files on Bartleby', { runKey, error: String(e) });
        });
      }
      await makeWritable(filesDir);
      await fs.rm(filesDir, { recursive: true, force: true });
      await removeSnapshot(snapshotDir);
    }
  }

  private moved(parent: string | null, expected: string, actual: string): never {
    if (parent !== null) throw new BranchMovedError(expected, actual);
    throw new MrHeadMovedError(expected, actual);
  }

  private abortedEarly(handle: string, signal: AbortSignal): null {
    if (signal.reason === 'stop') {
      try {
        this.deps.store.tasks.escalate(handle, 'Stopped by Mike.');
      } catch (e) {
        this.deps.log.error('could not escalate a stopped task', { task: handle, error: String(e) });
      }
    }
    return null;
  }

  private async execute(c: {
    req: HostRunRequest;
    runId: number;
    runKey: string;
    workDir: string;
    head: string | null;
    skills: readonly string[];
    timeoutMs: number;
    now: () => Date;
  }): Promise<RunReport | null> {
    const { req, runId, runKey, workDir, timeoutMs } = c;
    const { task, job, signal } = req;
    const { store, remote, log } = this.deps;
    const tail: string[] = [];
    const state: { initProblems: string[] | null } = { initProblems: null };
    const running: { stop?: () => void } = {};
    const stopRemote = (): void => {
      void remote
        .stopAll()
        .catch((e: unknown) => {
          log.warn('could not stop the run on Bartleby', { error: String(e) });
        })
        .finally(() => running.stop?.());
    };
    const parser = new StreamParser({
      now: c.now,
      log,
      onInit: (init) => {
        if (init.sessionId) store.runs.setSession(runId, init.sessionId);
        const problems = checkInit(init, {
          plugins: [{ name: jobPluginName(job.key), skills: c.skills }],
          mcpServers: [],
          cwd: workDir,
          resolveCwd: (p) => p,
        });
        state.initProblems = problems;
        if (problems.length > 0) stopRemote();
      },
    });
    const proc = remote.startRun(runKey, {
      timeoutMs,
      onStdoutLine: (line) => {
        parser.push(line);
      },
      onStderrLine: (line) => {
        tail.push(line);
        if (tail.length > STDERR_LINES) tail.shift();
      },
    });
    running.stop = () => proc.stop();
    if (proc.pid !== undefined) store.runs.setProcess(runId, proc.pid);
    const onAbort = (): void => {
      void remote
        .stopAll()
        .catch((e: unknown) => {
          log.warn('could not stop the run on Bartleby', { error: String(e) });
        })
        .finally(() => proc.stop());
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    const exec = await proc.result;
    signal.removeEventListener('abort', onAbort);

    const reason: unknown = signal.reason;
    const stopReason: StopReason | null = signal.aborted
      ? typeof reason === 'string' && STOP_REASONS.includes(reason)
        ? (reason as StopReason)
        : 'stop'
      : null;
    if (stopReason === 'shutdown') return null;

    let sweepNote: string | null = null;
    let files = null as Awaited<ReturnType<BartlebyRemoteApi['finish']>> | null;
    try {
      files = await remote.finish(runKey);
    } catch (e) {
      if (e instanceof BartlebyResumeOpenError) sweepNote = RESUME_DURING_RUN_NOTE;
      else if (e instanceof BartlebyRunnerError && e.code === RUNNER_EXIT.sweepFailed) sweepNote = SWEEP_FAILED_NOTE;
      else
        sweepNote = `Friday could not collect the run's results from Bartleby: ${e instanceof Error ? e.message : String(e)}`;
    }

    let reported = false;
    const initOk = state.initProblems !== null && state.initProblems.length === 0;
    if (stopReason === null && initOk && sweepNote === null && files !== null) {
      try {
        reported = (
          await this.deps.handback.process({
            task,
            job,
            runId,
            runKey,
            folder: workDir,
            cloneHead: c.head,
            files,
            remote,
            log,
          })
        ).reported;
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        log.error('Bartleby handback failed', { run: runId, error: message });
        try {
          store.tasks.appendNote(task.handle, `Friday could not read the run's results: ${message}`);
        } catch (err) {
          log.error('could not note a handback failure', { task: task.handle, error: String(err) });
        }
      }
    }

    const end: RunEnd = {
      exec,
      summary: parser.summary(),
      reported,
      initProblems: state.initProblems,
      stopReason,
      budgetUsd: job.settings.budget_usd,
      timeoutMs,
      stderrTail: tail.join('\n').slice(-500),
    };
    const decision: OutcomeDecision =
      sweepNote === null
        ? decideOutcome(end)
        : { outcome: 'failed', detail: sweepNote, taskNote: sweepNote, taskAction: 'escalate' };
    applyOutcome(store, task.handle, runId, end, decision);
    return this.report(runId, end, decision);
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

  private failedToFinish(runId: number, handle: string, err: unknown): RunReport {
    const message = (err instanceof Error ? err.message : String(err)).replace(/\.+$/, '');
    const note = `The run could not finish: ${message}.`;
    const decision: OutcomeDecision = { outcome: 'failed', detail: note, taskNote: note, taskAction: 'escalate' };
    const end: RunEnd = {
      exec: { code: 0, signal: null, stdout: '', stderr: '', timedOut: false, aborted: false, overflowed: false },
      summary: emptySummary(),
      reported: false,
      initProblems: null,
      stopReason: null,
      budgetUsd: 0,
      timeoutMs: 0,
      stderrTail: '',
    };
    applyOutcome(this.deps.store, handle, runId, end, decision);
    return this.report(runId, end, decision);
  }
}
