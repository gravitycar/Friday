import type { JobKey } from '../api/contract.js';
import type { RunExtras, RunReport } from '../runs/launcher.js';
import type { HostRunRequest } from './types.js';

export interface PreparedRun {
  extras: RunExtras;
  dispose(): Promise<void>;
}

export interface JobRunHook {
  prepare?(req: HostRunRequest): Promise<PreparedRun>;
  after?(req: HostRunRequest, report: RunReport): Promise<void>;
}

export type JobRunHooks = Readonly<Partial<Record<JobKey, JobRunHook>>>;
