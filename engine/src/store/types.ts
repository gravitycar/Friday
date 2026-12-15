import type { ActionResult, CreatedBy, Host, JobKey, OutwardAction, TaskStatus } from '../api/contract.js';

export type OpenStatus = 'new' | 'in progress' | 'needs feedback';
export type ClosedStatus = 'done-auto' | 'done' | 'cancelled';
export const OPEN_STATUSES: readonly OpenStatus[] = ['new', 'in progress', 'needs feedback'];
export const CLOSED_STATUSES: readonly ClosedStatus[] = ['done-auto', 'done', 'cancelled'];

export function isClosed(s: TaskStatus): s is ClosedStatus {
  return (CLOSED_STATUSES as readonly string[]).includes(s);
}

export interface TaskRecord {
  handle: string;
  name: string;
  job: JobKey;
  ref: string;
  parent_handle: string | null;
  status: TaskStatus;
  description: string;
  notes: string;
  prompt: string;
  created_by: CreatedBy;
  approved: boolean;
  run_host: Host | null;
  cost_usd: number;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
}

export interface NewTaskInput {
  job: JobKey;
  ref: string;
  subject?: string;
  name?: string;
  label?: string;
  parent?: string;
  description?: string;
  prompt?: string;
  notes?: string;
  created_by: CreatedBy;
  run_host?: Host;
  status?: 'new' | 'needs feedback';
}

export interface JobFindingInput {
  job: JobKey;
  ref: string;
  subject: string;
  description?: string;
  prompt?: string;
  facts: string;
}

export type RunOutcome = 'reported' | 'no_report' | 'budget_cap' | 'usage_limit' | 'stopped' | 'interrupted' | 'failed';

export interface RunRecord {
  id: number;
  task_handle: string;
  host: Host;
  folder: string;
  session_id: string | null;
  started_at: string;
  ended_at: string | null;
  cost_usd: number | null;
  outcome: RunOutcome | null;
  outcome_detail: string | null;
  job_commit: string;
  job_folder_dirty: boolean;
  is_retry: boolean;
  run_key: string | null;
  pid: number | null;
}

export interface StartRunInput {
  task: string;
  host: Host;
  folder: string;
  job_commit: string;
  job_folder_dirty: boolean;
  is_retry?: boolean;
  run_key?: string | null;
}

export interface EndRunInput {
  outcome: RunOutcome;
  cost_usd?: number | null;
  session_id?: string | null;
  detail?: string | null;
}

export interface ActionInput {
  task: string;
  run_id?: number | null;
  action: OutwardAction;
  target: string;
  scope?: string | null;
  result: ActionResult;
  reason?: string | null;
  detail?: string | null;
}

export interface ActionRow {
  at: string;
  action: OutwardAction;
  target: string;
  scope: string | null;
  result: ActionResult;
  reason: string | null;
  detail: string | null;
  run_started_at: string | null;
}

export interface ActionCountFilter {
  job: JobKey;
  action: OutwardAction;
  result?: ActionResult;
  scope?: string;
  target?: string;
  ref?: string;
}

export type EngineControl = 'running' | 'paused' | 'stopped';

export interface PersistedEngineState {
  control: EngineControl;
  usage_paused_until: string | null;
  updated_at: string;
}

export interface TaskChange {
  task: TaskRecord;
  from: TaskStatus;
}
