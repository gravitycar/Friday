import type { Host } from '../api/contract.js';
import type { Db } from './db.js';
import {
  ClosedTaskError,
  NotApprovedError,
  RunAlreadyEndedError,
  RunAlreadyOpenError,
  RunNotFoundError,
  TaskNotFoundError,
} from './errors.js';
import type { EndRunInput, RunOutcome, RunRecord, StartRunInput } from './types.js';

interface RunRow {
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
  job_folder_dirty: number;
  is_retry: number;
  run_key: string | null;
  pid: number | null;
}

const SELECT = `SELECT r.id, t.handle AS task_handle, r.host, r.folder, r.session_id, r.started_at, r.ended_at,
  r.cost_usd, r.outcome, r.outcome_detail, r.job_commit, r.job_folder_dirty, r.is_retry,
  r.run_key, r.pid
  FROM runs r JOIN tasks t ON t.id = r.task_id`;

function toRecord(r: RunRow): RunRecord {
  return { ...r, job_folder_dirty: r.job_folder_dirty === 1, is_retry: r.is_retry === 1 };
}

interface TaskLookup {
  id: number;
  name: string;
  status: string;
  approved: number;
  closed_at: string | null;
}

export class RunLog {
  constructor(
    private readonly db: Db,
    private readonly now: () => Date,
  ) {}

  private get(runId: number): RunRecord {
    const r = this.db.prepare(`${SELECT} WHERE r.id = ?`).get(runId) as RunRow | undefined;
    if (!r) throw new RunNotFoundError(runId);
    return toRecord(r);
  }

  private taskId(handle: string): number {
    const r = this.db.prepare('SELECT id FROM tasks WHERE handle = ?').get(handle) as { id: number } | undefined;
    if (!r) throw new TaskNotFoundError(handle);
    return r.id;
  }

  start(input: StartRunInput): RunRecord {
    return this.db.transaction(() => {
      const task = this.db
        .prepare('SELECT id, name, status, approved, closed_at FROM tasks WHERE handle = ?')
        .get(input.task) as TaskLookup | undefined;
      if (!task) throw new TaskNotFoundError(input.task);
      if (task.closed_at !== null) throw new ClosedTaskError(task.name, task.status);
      if (task.approved !== 1) throw new NotApprovedError(task.name);
      const open = this.db.prepare('SELECT 1 FROM runs WHERE task_id = ? AND ended_at IS NULL').get(task.id);
      if (open) throw new RunAlreadyOpenError(task.name);
      const at = this.now().toISOString();
      const info = this.db
        .prepare(
          `INSERT INTO runs (task_id, host, folder, started_at, job_commit, job_folder_dirty, is_retry, run_key)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          task.id,
          input.host,
          input.folder,
          at,
          input.job_commit,
          input.job_folder_dirty ? 1 : 0,
          input.is_retry ? 1 : 0,
          input.run_key ?? null,
        );
      this.db.prepare(`UPDATE tasks SET status = 'in progress', updated_at = ? WHERE id = ?`).run(at, task.id);
      return this.get(Number(info.lastInsertRowid));
    })();
  }

  setSession(runId: number, sessionId: string): RunRecord {
    this.get(runId);
    this.db.prepare('UPDATE runs SET session_id = ? WHERE id = ?').run(sessionId, runId);
    return this.get(runId);
  }

  setProcess(runId: number, pid: number): RunRecord {
    this.get(runId);
    this.db.prepare('UPDATE runs SET pid = ? WHERE id = ?').run(pid, runId);
    return this.get(runId);
  }

  end(runId: number, result: EndRunInput): RunRecord {
    return this.db.transaction(() => {
      const run = this.db.prepare('SELECT task_id, ended_at FROM runs WHERE id = ?').get(runId) as
        { task_id: number; ended_at: string | null } | undefined;
      if (!run) throw new RunNotFoundError(runId);
      if (run.ended_at !== null) throw new RunAlreadyEndedError(runId);
      const at = this.now().toISOString();
      this.db
        .prepare(
          `UPDATE runs SET ended_at = ?, outcome = ?, outcome_detail = ?, cost_usd = ?,
             session_id = COALESCE(?, session_id) WHERE id = ?`,
        )
        .run(at, result.outcome, result.detail ?? null, result.cost_usd ?? null, result.session_id ?? null, runId);
      this.db
        .prepare(
          `UPDATE tasks SET cost_usd = COALESCE((SELECT SUM(cost_usd) FROM runs WHERE task_id = ?), 0) WHERE id = ?`,
        )
        .run(run.task_id, run.task_id);
      return this.get(runId);
    })();
  }

  forTask(handle: string): RunRecord[] {
    const id = this.taskId(handle);
    return (this.db.prepare(`${SELECT} WHERE r.task_id = ? ORDER BY r.started_at, r.id`).all(id) as RunRow[]).map(
      toRecord,
    );
  }

  last(handle: string): RunRecord | undefined {
    const id = this.taskId(handle);
    const r = this.db.prepare(`${SELECT} WHERE r.task_id = ? ORDER BY r.started_at DESC, r.id DESC LIMIT 1`).get(id) as
      RunRow | undefined;
    return r ? toRecord(r) : undefined;
  }

  open(): RunRecord[] {
    return (this.db.prepare(`${SELECT} WHERE r.ended_at IS NULL ORDER BY r.started_at, r.id`).all() as RunRow[]).map(
      toRecord,
    );
  }

  markInterrupted(): RunRecord[] {
    return this.db.transaction(() => {
      const open = this.open();
      const at = this.now().toISOString();
      const mark = this.db.prepare(`UPDATE runs SET ended_at = ?, outcome = 'interrupted' WHERE id = ?`);
      for (const run of open) mark.run(at, run.id);
      return open.map((r) => this.get(r.id));
    })();
  }
}
