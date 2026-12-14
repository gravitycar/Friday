import { createHash } from 'node:crypto';
import type { JobKey, JobProblem } from '../api/contract.js';
import type { Logger } from '../log.js';
import { loadEngineSettings, resolvedCheckout } from '../settings/engine-settings.js';
import type { EngineSettingsFile } from '../settings/engine-settings.js';
import type { Store } from '../store/index.js';
import { JobErrorItems, problemLine } from './error-items.js';
import { EngineSettingsError, JobErrorItemConflictError } from './errors.js';
import { loadJob, relJobFile, scanJobFolders } from './job-file.js';
import type { JobFile, JobFileProblem, JobFolderScan, JobLoadResult } from './job-file.js';
import { JOB_KEYS } from './registry.js';

export const DEFAULT_POLL_MS = 3000;

export interface JobStatus {
  key: JobKey;
  job: JobFile | null;
  problems: readonly JobFileProblem[];
  problem: JobProblem | null;
  since: string | null;
}

export interface JobLibraryDeps {
  store: Store;
  settings?: () => Promise<EngineSettingsFile>;
  scan?: (checkout: string) => Promise<JobFolderScan>;
  load?: (checkout: string, key: JobKey) => Promise<JobLoadResult>;
  now?: () => Date;
  log: Logger;
  pollMs?: number;
}

interface KeyState {
  job: JobFile | null;
  problems: readonly JobFileProblem[];
  signature: string | null;
  since: string | null;
}

function sortedProblems(problems: readonly JobFileProblem[]): JobFileProblem[] {
  return [...problems].sort((a, b) => (a.line ?? Infinity) - (b.line ?? Infinity));
}

function unreadable(key: JobKey, err: unknown): JobLoadResult {
  const reason = err instanceof Error ? err.message : String(err);
  const relFile = relJobFile(key);
  return {
    ok: false,
    key,
    relFile,
    problems: [{ file: relFile, field: null, line: null, message: `Friday could not read the job folder: ${reason}` }],
  };
}

export class JobLibrary {
  private readonly store: Store;
  private readonly settings: () => Promise<EngineSettingsFile>;
  private readonly scan: (checkout: string) => Promise<JobFolderScan>;
  private readonly load: (checkout: string, key: JobKey) => Promise<JobLoadResult>;
  private readonly now: () => Date;
  private readonly log: Logger;
  private readonly pollMs: number;
  private readonly errorItems: JobErrorItems;
  private readonly state = new Map<JobKey, KeyState>();
  private chain: Promise<unknown> = Promise.resolve();
  private pending = 0;
  private timer: NodeJS.Timeout | null = null;
  private started = false;
  private lastSettingsError: string | null = null;

  constructor(deps: JobLibraryDeps) {
    this.store = deps.store;
    this.settings = deps.settings ?? (() => loadEngineSettings());
    this.scan = deps.scan ?? scanJobFolders;
    this.load = deps.load ?? loadJob;
    this.now = deps.now ?? (() => new Date());
    this.log = deps.log;
    this.pollMs = deps.pollMs ?? DEFAULT_POLL_MS;
    this.errorItems = new JobErrorItems(this.store, this.log);
    for (const key of JOB_KEYS) this.state.set(key, { job: null, problems: [], signature: null, since: null });
  }

  async start(): Promise<void> {
    if (this.started) throw new Error('job library already started');
    this.started = true;
    await this.refresh();
    this.timer = setInterval(() => {
      if (this.pending > 0) return;
      this.refresh().catch((err: unknown) => {
        this.log.error('job folder scan failed', { error: err });
      });
    }, this.pollMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    await this.chain;
  }

  refresh(): Promise<void> {
    return this.enqueue(async () => {
      const checkout = await this.checkout();
      if (checkout === null) return;
      let scan: JobFolderScan | null = null;
      try {
        scan = await this.scan(checkout);
      } catch (err) {
        for (const key of JOB_KEYS) this.apply(key, unreadable(key, err));
        return;
      }
      for (const key of JOB_KEYS) {
        const result = scan.jobs.get(key);
        if (result === undefined) throw new Error(`scan returned no result for the ${key} job`);
        this.apply(key, result);
      }
      this.errorItems.syncUnknown(scan.unknown);
    });
  }

  reload(key: JobKey): Promise<JobStatus> {
    return this.enqueue(async () => {
      const checkout = await this.checkout();
      if (checkout !== null) {
        let result: JobLoadResult;
        try {
          result = await this.load(checkout, key);
        } catch (err) {
          result = unreadable(key, err);
        }
        this.apply(key, result);
      }
      return this.status(key);
    });
  }

  job(key: JobKey): JobFile | null {
    return this.entry(key).job;
  }

  runnable(key: JobKey): boolean {
    return this.job(key) !== null;
  }

  status(key: JobKey): JobStatus {
    const s = this.entry(key);
    const first = s.problems[0];
    return {
      key,
      job: s.job,
      problems: s.problems,
      problem: first === undefined ? null : { ...first, using_last_good: s.job !== null },
      since: s.since,
    };
  }

  statuses(): JobStatus[] {
    return JOB_KEYS.map((key) => this.status(key));
  }

  private entry(key: JobKey): KeyState {
    const s = this.state.get(key);
    if (s === undefined) throw new Error(`unknown job key ${key}`);
    return s;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    this.pending++;
    const run = this.chain.then(fn);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run.finally(() => {
      this.pending--;
    });
  }

  private async checkout(): Promise<string | null> {
    try {
      const checkout = resolvedCheckout(await this.settings());
      this.lastSettingsError = null;
      return checkout;
    } catch (err) {
      if (!(err instanceof EngineSettingsError)) throw err;
      if (this.lastSettingsError !== err.message) {
        this.lastSettingsError = err.message;
        this.log.error('engine settings are not valid; job folders were not scanned', {
          field: err.field,
          message: err.message,
        });
      }
      return null;
    }
  }

  private apply(key: JobKey, result: JobLoadResult): void {
    const s = this.entry(key);
    if (result.ok) {
      const signature = `ok:${result.job.file}:${createHash('sha256').update(result.job.text).digest('hex')}`;
      if (signature === s.signature) return;
      this.errorItems.resolve(key);
      this.log.info('job reloaded', { job: key, file: result.job.relFile });
      s.job = result.job;
      s.problems = [];
      s.since = null;
      s.signature = signature;
      return;
    }
    const problems = sortedProblems(result.problems);
    const signature = `bad:${JSON.stringify(problems)}`;
    if (signature === s.signature) return;
    this.log.warn('job file is not valid', {
      job: key,
      problem: problems[0] === undefined ? null : problemLine(problems[0]),
      usingLastGood: s.job !== null,
    });
    try {
      this.errorItems.report(key, problems, s.job !== null);
    } catch (err) {
      if (!(err instanceof JobErrorItemConflictError)) throw err;
      this.log.error('job file error item could not be opened', { job: key, message: err.message });
    }
    if (s.problems.length === 0) s.since = this.now().toISOString();
    s.problems = problems;
    s.signature = signature;
  }
}
