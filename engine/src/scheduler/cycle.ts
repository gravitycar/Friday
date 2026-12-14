import type { ActionGate } from '../actions/gate.js';
import type { GitLabReader } from '../gitlab/client.js';
import type { JobFile } from '../jobs/job-file.js';
import { jobDefinition } from '../jobs/registry.js';
import type { Logger } from '../log.js';
import type { EngineSettingsCache } from '../settings-cache.js';
import type { Store } from '../store/index.js';
import { PrecheckMissingError, PrecheckTimeoutError } from './errors.js';
import { classifyCycleError } from './failure-items.js';
import type { CycleFailureItems } from './failure-items.js';
import { applyFindings } from './findings.js';
import type { MikeIdentity } from './identity.js';
import type { Clock, CycleReport, PrecheckContext, PrecheckTable } from './types.js';

export const PRECHECK_TIMEOUT_MS = 5 * 60_000;

export interface CycleDeps {
  store: Store;
  gitlab: GitLabReader;
  gate: ActionGate;
  identity: MikeIdentity;
  settings: EngineSettingsCache;
  prechecks: PrecheckTable;
  failures: CycleFailureItems;
  clock: Clock;
  log: Logger;
}

export async function runCycle(deps: CycleDeps, job: JobFile, due: Date, stop: AbortSignal): Promise<CycleReport> {
  const started = deps.clock.now();
  const timeout = new AbortController();
  const timerStop = new AbortController();
  void deps.clock.sleep(PRECHECK_TIMEOUT_MS, timerStop.signal).then(() => {
    if (!timerStop.signal.aborted) timeout.abort(new PrecheckTimeoutError(job.key, PRECHECK_TIMEOUT_MS));
  });
  const signal = AbortSignal.any([stop, timeout.signal]);
  const report: CycleReport = {
    job: job.key,
    due: due.toISOString(),
    started_at: started.toISOString(),
    ended_at: started.toISOString(),
    outcome: 'quiet',
    created: 0,
    updated: 0,
    unchanged: 0,
    error: null,
  };
  try {
    const id = jobDefinition(job.key).precheck;
    const precheck = id === null ? undefined : deps.prechecks[id];
    if (precheck === undefined) throw new PrecheckMissingError(job.key);
    const me = await raceAbort(deps.identity.get(signal), signal);
    const repos = deps.settings.current().repos;
    const ctx: PrecheckContext = {
      job,
      gitlab: deps.gitlab,
      gate: deps.gate,
      me,
      repos,
      store: deps.store,
      now: started,
      signal,
      log: deps.log,
    };
    const result = await raceAbort(precheck(ctx), signal);
    const applied = applyFindings(deps.store, job, repos, result.findings);
    report.created = applied.recorded.filter((r) => r.created).length;
    report.updated = applied.recorded.length - report.created;
    report.unchanged = applied.unchanged;
    if (result.after !== undefined && applied.recorded.length > 0) {
      await raceAbort(result.after(applied.recorded, ctx), signal);
    }
    deps.failures.resolve(job.key);
    report.outcome = applied.recorded.length > 0 ? 'work' : 'quiet';
  } catch (err) {
    report.outcome = 'failed';
    if (stop.aborted) {
      report.error = 'engine stopping';
    } else {
      const reason = timeout.signal.aborted ? (timeout.signal.reason as unknown) : err;
      report.error = classifyCycleError(reason).message;
      deps.failures.report(job.key, reason);
      if (classifyCycleError(reason).kind === 'credential') deps.identity.forget();
    }
  } finally {
    timerStop.abort();
  }
  const ended = deps.clock.now();
  report.ended_at = ended.toISOString();
  const fields = {
    job: job.key,
    outcome: report.outcome,
    created: report.created,
    updated: report.updated,
    unchanged: report.unchanged,
    ms: ended.getTime() - started.getTime(),
  };
  if (report.outcome === 'failed') deps.log.error('cycle finished', { ...fields, error: report.error });
  else deps.log.info('cycle finished', fields);
  return report;
}

function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    work.catch(() => undefined);
    return Promise.reject(abortReason(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(abortReason(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

function abortReason(signal: AbortSignal): Error {
  const reason = signal.reason as unknown;
  return reason instanceof Error ? reason : new Error('cycle aborted');
}
