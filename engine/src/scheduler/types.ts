import type { ActionGate } from '../actions/gate.js';
import type { JobKey } from '../api/contract.js';
import type { GitLabReader } from '../gitlab/client.js';
import type { GitLabUser } from '../gitlab/types.js';
import type { JobFile } from '../jobs/job-file.js';
import type { PrecheckId } from '../jobs/registry.js';
import type { Logger } from '../log.js';
import type { RepoConfig } from '../settings/engine-settings.js';
import type { Store, TaskRecord } from '../store/index.js';

export interface Clock {
  now(): Date;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

export interface PrecheckContext {
  job: JobFile;
  gitlab: GitLabReader;
  gate: ActionGate;
  me: GitLabUser;
  repos: readonly RepoConfig[];
  store: Store;
  now: Date;
  signal: AbortSignal;
  log: Logger;
}

export interface Finding {
  ref: string;
  subject: string;
  facts: string;
  values: Readonly<Record<string, string>>;
  description?: string;
  seen: { key: string; value: string };
}

export interface RecordedFinding {
  finding: Finding;
  task: TaskRecord;
  created: boolean;
}

export interface PrecheckResult {
  findings: readonly Finding[];
  after?: (recorded: readonly RecordedFinding[], ctx: PrecheckContext) => Promise<void>;
}

export type Precheck = (ctx: PrecheckContext) => Promise<PrecheckResult>;
export type PrecheckTable = Readonly<Partial<Record<PrecheckId, Precheck>>>;

export type CycleOutcome = 'quiet' | 'work' | 'failed';

export interface CycleReport {
  job: JobKey;
  due: string;
  started_at: string;
  ended_at: string;
  outcome: CycleOutcome;
  created: number;
  updated: number;
  unchanged: number;
  error: string | null;
}
