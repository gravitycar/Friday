import type { JobKey } from '../api/contract.js';
import type { Db } from './db.js';
import { InvalidTaskInputError, TaskNotFoundError } from './errors.js';
import type { ActionCountFilter, ActionInput, ActionRow, EngineControl, PersistedEngineState } from './types.js';

const ACTION_SELECT = `SELECT a.at, a.action, a.target, a.scope, a.result, a.reason, a.detail, r.started_at AS run_started_at
  FROM actions a LEFT JOIN runs r ON r.id = a.run_id`;

export class ActionLog {
  constructor(
    private readonly db: Db,
    private readonly now: () => Date,
  ) {}

  record(input: ActionInput): ActionRow {
    return this.db.transaction(() => {
      const task = this.db.prepare('SELECT id, job FROM tasks WHERE handle = ?').get(input.task) as
        { id: number; job: string } | undefined;
      if (!task) throw new TaskNotFoundError(input.task);
      const refused = input.result === 'refused';
      const hasReason = input.reason !== undefined && input.reason !== null && input.reason !== '';
      if (refused && !hasReason) throw new InvalidTaskInputError('A refused action needs a reason');
      if (!refused && hasReason) throw new InvalidTaskInputError('Only a refused action carries a reason');
      const at = this.now().toISOString();
      const info = this.db
        .prepare(
          `INSERT INTO actions (task_id, run_id, job, action, target, scope, result, reason, at, detail)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          task.id,
          input.run_id ?? null,
          task.job,
          input.action,
          input.target,
          input.scope ?? null,
          input.result,
          hasReason ? input.reason : null,
          at,
          input.detail ?? null,
        );
      return this.db.prepare(`${ACTION_SELECT} WHERE a.id = ?`).get(info.lastInsertRowid) as ActionRow;
    })();
  }

  forTask(handle: string): ActionRow[] {
    const task = this.db.prepare('SELECT id FROM tasks WHERE handle = ?').get(handle) as { id: number } | undefined;
    if (!task) throw new TaskNotFoundError(handle);
    return this.db.prepare(`${ACTION_SELECT} WHERE a.task_id = ? ORDER BY a.at, a.id`).all(task.id) as ActionRow[];
  }

  count(filter: ActionCountFilter): number {
    const where = ['a.job = ?', 'a.action = ?', 'a.result = ?'];
    const params: unknown[] = [filter.job, filter.action, filter.result ?? 'done'];
    if (filter.scope !== undefined) {
      where.push('a.scope = ?');
      params.push(filter.scope);
    }
    if (filter.target !== undefined) {
      where.push('a.target = ?');
      params.push(filter.target);
    }
    if (filter.ref !== undefined) {
      where.push('t.ref = ?');
      params.push(filter.ref);
    }
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM actions a JOIN tasks t ON t.id = a.task_id WHERE ${where.join(' AND ')}`)
      .get(...params) as { n: number };
    return row.n;
  }
}

export class HandledMarkers {
  constructor(
    private readonly db: Db,
    private readonly now: () => Date,
  ) {}

  get(job: JobKey, key: string): { value: string | null; at: string } | undefined {
    return this.db.prepare('SELECT value, at FROM handled WHERE job = ? AND key = ?').get(job, key) as
      { value: string | null; at: string } | undefined;
  }

  isHandled(job: JobKey, key: string): boolean {
    return this.get(job, key) !== undefined;
  }

  mark(job: JobKey, key: string, value?: string | null): void {
    this.db
      .prepare('INSERT OR REPLACE INTO handled (job, key, value, at) VALUES (?, ?, ?, ?)')
      .run(job, key, value ?? null, this.now().toISOString());
  }

  withPrefix(prefix: string): { job: JobKey; key: string; value: string | null }[] {
    const escaped = prefix.replace(/[\\%_]/g, (c) => `\\${c}`);
    return this.db.prepare(`SELECT job, key, value FROM handled WHERE key LIKE ? || '%' ESCAPE '\\'`).all(escaped) as {
      job: JobKey;
      key: string;
      value: string | null;
    }[];
  }

  clear(job: JobKey, key: string): void {
    this.db.prepare('DELETE FROM handled WHERE job = ? AND key = ?').run(job, key);
  }
}

export class EngineStateStore {
  constructor(
    private readonly db: Db,
    private readonly now: () => Date,
  ) {}

  get(): PersistedEngineState {
    return this.db
      .prepare('SELECT control, usage_paused_until, updated_at FROM engine_state WHERE id = 1')
      .get() as PersistedEngineState;
  }

  setControl(control: EngineControl): PersistedEngineState {
    this.db
      .prepare('UPDATE engine_state SET control = ?, updated_at = ? WHERE id = 1')
      .run(control, this.now().toISOString());
    return this.get();
  }

  setUsagePause(untilIso: string | null): PersistedEngineState {
    if (untilIso !== null) {
      const parsed = new Date(untilIso);
      if (Number.isNaN(parsed.getTime()) || parsed.toISOString() !== untilIso) {
        throw new InvalidTaskInputError(`Usage pause time must be an ISO timestamp, got "${untilIso}"`);
      }
    }
    this.db
      .prepare('UPDATE engine_state SET usage_paused_until = ?, updated_at = ? WHERE id = 1')
      .run(untilIso, this.now().toISOString());
    return this.get();
  }
}
