import type { CreatedBy, Host, JobKey, TaskStatus } from '../api/contract.js';
import type { Logger } from '../log.js';
import type { Db } from './db.js';
import {
  ClosedTaskError,
  FieldTooLongError,
  InvalidTaskInputError,
  NotAwaitingApprovalError,
  OpenTaskExistsError,
  ParentHasOpenChildrenError,
  TaskNotFoundError,
} from './errors.js';
import { charLength, checkText, LIMITS, newHandle, shortRef, taskName } from './naming.js';
import { isClosed } from './types.js';
import type { JobFindingInput, NewTaskInput, TaskChange, TaskRecord } from './types.js';

const TRIM_MARKER = '[Earlier notes trimmed.]';
const CASCADE_NOTE = 'Cancelled with its parent task.';
const CHILDREN_CLOSED_NOTE = 'All child tasks closed.';
const OPEN_SQL = `t.closed_at IS NULL`;

interface TaskRow {
  id: number;
  handle: string;
  name: string;
  job: JobKey;
  ref: string;
  parent_id: number | null;
  parent_handle: string | null;
  status: TaskStatus;
  description: string;
  notes: string;
  prompt: string;
  created_by: CreatedBy;
  approved: number;
  run_host: Host | null;
  cost_usd: number;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
}

const SELECT = `SELECT t.*, p.handle AS parent_handle FROM tasks t LEFT JOIN tasks p ON p.id = t.parent_id`;

function toRecord(r: TaskRow): TaskRecord {
  return {
    handle: r.handle,
    name: r.name,
    job: r.job,
    ref: r.ref,
    parent_handle: r.parent_handle,
    status: r.status,
    description: r.description,
    notes: r.notes,
    prompt: r.prompt,
    created_by: r.created_by,
    approved: r.approved === 1,
    run_host: r.run_host,
    cost_usd: r.cost_usd,
    created_at: r.created_at,
    updated_at: r.updated_at,
    closed_at: r.closed_at,
  };
}

function isHandleClash(err: unknown): boolean {
  const e = err as { code?: string; message?: string };
  return e.code === 'SQLITE_CONSTRAINT_UNIQUE' && (e.message ?? '').includes('tasks.handle');
}

export class TaskStore {
  constructor(
    private readonly db: Db,
    private readonly now: () => Date,
    private readonly log: Logger,
  ) {}

  private stamp(): string {
    return this.now().toISOString();
  }

  private row(handle: string): TaskRow {
    const r = this.db.prepare(`${SELECT} WHERE t.handle = ?`).get(handle) as TaskRow | undefined;
    if (!r) throw new TaskNotFoundError(handle);
    return r;
  }

  private rowById(id: number): TaskRow {
    return this.db.prepare(`${SELECT} WHERE t.id = ?`).get(id) as TaskRow;
  }

  private openRow(handle: string): TaskRow {
    const r = this.row(handle);
    if (r.closed_at !== null) throw new ClosedTaskError(r.name, r.status);
    return r;
  }

  private all(where: string, ...params: unknown[]): TaskRecord[] {
    return (this.db.prepare(`${SELECT} ${where}`).all(...params) as TaskRow[]).map(toRecord);
  }

  private openChildren(id: number): TaskRow[] {
    return this.db
      .prepare(`${SELECT} WHERE t.parent_id = ? AND ${OPEN_SQL} ORDER BY t.created_at, t.id`)
      .all(id) as TaskRow[];
  }

  private mergeNotes(task: TaskRow, text: string): string {
    const addition = text.trim();
    if (addition === '') throw new InvalidTaskInputError('A note must not be empty');
    if (charLength(addition) > LIMITS.notes) throw new FieldTooLongError('notes', LIMITS.notes, charLength(addition));
    const combined = task.notes === '' ? addition : `${task.notes}\n\n${addition}`;
    if (charLength(combined) <= LIMITS.notes) return combined;
    const paragraphs = combined.split('\n\n').filter((p) => p !== TRIM_MARKER);
    while (paragraphs.length > 1) {
      paragraphs.shift();
      const candidate = `${TRIM_MARKER}\n\n${paragraphs.join('\n\n')}`;
      if (charLength(candidate) <= LIMITS.notes) {
        this.log.warn('task notes trimmed', { task: task.name });
        return candidate;
      }
    }
    this.log.warn('task notes trimmed', { task: task.name });
    return addition;
  }

  private write(
    task: TaskRow,
    fields: { status?: TaskStatus; notes?: string; prompt?: string; approved?: boolean },
  ): void {
    const at = this.stamp();
    const status = fields.status ?? task.status;
    const closedAt = isClosed(status) ? at : null;
    this.db
      .prepare(
        `UPDATE tasks SET status = ?, notes = ?, prompt = ?, approved = ?, updated_at = ?, closed_at = ? WHERE id = ?`,
      )
      .run(
        status,
        fields.notes ?? task.notes,
        fields.prompt ?? task.prompt,
        (fields.approved ?? task.approved === 1) ? 1 : 0,
        at,
        closedAt,
        task.id,
      );
  }

  private move(task: TaskRow, status: TaskStatus, note?: string): TaskChange {
    this.write(task, { status, notes: note === undefined ? undefined : this.mergeNotes(task, note) });
    return { task: toRecord(this.rowById(task.id)), from: task.status };
  }

  create(input: NewTaskInput): TaskRecord {
    return this.db.transaction(() => {
      checkText('ref', input.ref);
      const hasName = input.name !== undefined;
      if (hasName === (input.subject !== undefined)) {
        throw new InvalidTaskInputError('Give exactly one of subject or name');
      }
      let name: string;
      if (input.name !== undefined) {
        name = input.name;
        checkText('name', name);
        if (!name.includes(shortRef(input.ref))) {
          throw new InvalidTaskInputError(`Task name "${name}" must contain its ref ${shortRef(input.ref)}`);
        }
      } else {
        name = taskName({ job: input.job, ref: input.ref, subject: input.subject ?? '', label: input.label });
        checkText('name', name);
      }
      const description = input.description ?? '';
      const prompt = input.prompt ?? '';
      const notes = input.notes ?? '';
      checkText('description', description);
      checkText('prompt', prompt);
      checkText('notes', notes);
      const status = input.status ?? 'new';
      if (input.created_by === 'agent' && status !== 'new') {
        throw new InvalidTaskInputError('A task created by an agent must start as new');
      }
      let parentId: number | null = null;
      if (input.parent !== undefined) {
        parentId = this.openRow(input.parent).id;
      } else {
        const existing = this.openFor(input.job, input.ref);
        if (existing) throw new OpenTaskExistsError(existing.name);
      }
      const at = this.stamp();
      const insert = this.db.prepare(
        `INSERT INTO tasks (handle, name, job, ref, parent_id, status, description, notes, prompt, created_by, approved,
          run_host, cost_usd, created_at, updated_at, closed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, NULL)`,
      );
      let handle = newHandle();
      for (let attempt = 0; ; attempt++) {
        try {
          insert.run(
            handle,
            name,
            input.job,
            input.ref,
            parentId,
            status,
            description,
            notes,
            prompt,
            input.created_by,
            input.created_by === 'agent' ? 0 : 1,
            input.run_host ?? null,
            at,
            at,
          );
          break;
        } catch (err) {
          if (attempt === 0 && isHandleClash(err)) {
            handle = newHandle();
            continue;
          }
          throw err;
        }
      }
      return this.get(handle);
    })();
  }

  recordFinding(input: JobFindingInput): { task: TaskRecord; created: boolean } {
    return this.db.transaction(() => {
      const existing = this.openFor(input.job, input.ref);
      if (!existing) {
        const task = this.create({
          job: input.job,
          ref: input.ref,
          subject: input.subject,
          description: input.description,
          prompt: input.prompt,
          notes: input.facts,
          created_by: 'job',
        });
        return { task, created: true };
      }
      const row = this.row(existing.handle);
      if (input.prompt !== undefined) checkText('prompt', input.prompt);
      this.write(row, { notes: this.mergeNotes(row, input.facts), prompt: input.prompt });
      return { task: this.get(existing.handle), created: false };
    })();
  }

  get(handle: string): TaskRecord {
    return toRecord(this.row(handle));
  }

  find(handle: string): TaskRecord | undefined {
    const r = this.db.prepare(`${SELECT} WHERE t.handle = ?`).get(handle) as TaskRow | undefined;
    return r ? toRecord(r) : undefined;
  }

  openFor(job: JobKey, ref: string): TaskRecord | undefined {
    return this.all(`WHERE t.job = ? AND t.ref = ? AND t.parent_id IS NULL AND ${OPEN_SQL}`, job, ref)[0];
  }

  children(handle: string): TaskRecord[] {
    const parent = this.row(handle);
    return this.all('WHERE t.parent_id = ? ORDER BY t.created_at, t.id', parent.id);
  }

  findByName(name: string, opts?: { openOnly?: boolean }): TaskRecord[] {
    const open = opts?.openOnly ? ` AND ${OPEN_SQL}` : '';
    return this.all(`WHERE lower(t.name) = lower(?)${open} ORDER BY t.created_at DESC, t.id DESC`, name);
  }

  appendNote(handle: string, text: string): TaskRecord {
    return this.db.transaction(() => {
      const row = this.openRow(handle);
      this.write(row, { notes: this.mergeNotes(row, text) });
      return this.get(handle);
    })();
  }

  setPrompt(handle: string, prompt: string): TaskRecord {
    return this.db.transaction(() => {
      const row = this.openRow(handle);
      checkText('prompt', prompt);
      this.write(row, { prompt });
      return this.get(handle);
    })();
  }

  markInProgress(handle: string): TaskRecord {
    return this.db.transaction(() => {
      this.move(this.openRow(handle), 'in progress');
      return this.get(handle);
    })();
  }

  requeue(handle: string, note?: string): TaskRecord {
    return this.db.transaction(() => {
      this.move(this.openRow(handle), 'new', note);
      return this.get(handle);
    })();
  }

  escalate(handle: string, note: string): TaskRecord {
    return this.db.transaction(() => {
      this.move(this.openRow(handle), 'needs feedback', note);
      return this.get(handle);
    })();
  }

  approve(handle: string): TaskRecord {
    return this.db.transaction(() => {
      const row = this.openRow(handle);
      if (!this.isAwaitingApproval(toRecord(row))) throw new NotAwaitingApprovalError(row.name);
      this.write(row, { approved: true });
      return this.get(handle);
    })();
  }

  close(
    handle: string,
    status: 'done-auto' | 'done',
    opts?: { note?: string; whenChildrenOpen?: 'refuse' | 'wait' },
  ): { task: TaskRecord; waiting: boolean; changes: TaskChange[] } {
    return this.db.transaction(() => {
      const row = this.openRow(handle);
      const changes: TaskChange[] = [];
      const open = this.openChildren(row.id);
      if (open.length > 0) {
        if ((opts?.whenChildrenOpen ?? 'refuse') === 'refuse') {
          throw new ParentHasOpenChildrenError(
            row.name,
            open.map((c) => c.name),
          );
        }
        if (row.status !== 'in progress') changes.push(this.move(row, 'in progress', opts?.note));
        else if (opts?.note !== undefined) this.move(row, 'in progress', opts.note);
        return { task: this.get(handle), waiting: true, changes };
      }
      changes.push(this.move(row, status, opts?.note));
      this.autoCloseAncestors(row, changes);
      return { task: this.get(handle), waiting: false, changes };
    })();
  }

  cancel(handle: string, note?: string): { task: TaskRecord; changes: TaskChange[] } {
    return this.db.transaction(() => {
      const row = this.openRow(handle);
      const changes: TaskChange[] = [];
      const cancelBelow = (id: number): void => {
        for (const child of this.openChildren(id)) {
          cancelBelow(child.id);
          changes.push(this.move(this.rowById(child.id), 'cancelled', CASCADE_NOTE));
        }
      };
      cancelBelow(row.id);
      changes.push(this.move(this.rowById(row.id), 'cancelled', note));
      this.autoCloseAncestors(row, changes);
      return { task: this.get(handle), changes };
    })();
  }

  private autoCloseAncestors(start: TaskRow, changes: TaskChange[]): void {
    let current = start;
    while (current.parent_id !== null) {
      const parent = this.rowById(current.parent_id);
      if (parent.closed_at !== null) return;
      if (this.openChildren(parent.id).length > 0) return;
      if (parent.status === 'needs feedback') {
        this.move(parent, 'needs feedback', CHILDREN_CLOSED_NOTE);
        return;
      }
      const kids = this.db.prepare('SELECT status FROM tasks WHERE parent_id = ?').all(parent.id) as {
        status: TaskStatus;
      }[];
      const status = kids.every((k) => k.status === 'done-auto') ? 'done-auto' : 'done';
      changes.push(this.move(parent, status, CHILDREN_CLOSED_NOTE));
      current = parent;
    }
  }

  listNeedsMe(): TaskRecord[] {
    return this.all(
      `WHERE t.status = 'needs feedback' OR (t.status = 'new' AND t.created_by = 'agent' AND t.approved = 0)
       ORDER BY t.updated_at DESC, t.id DESC`,
    );
  }

  listHandled(q: { from: string; to: string; search?: string | null }): TaskRecord[] {
    const search = q.search ?? '';
    if (search === '') {
      return this.all(
        `WHERE t.status = 'done-auto' AND t.closed_at >= ? AND t.closed_at < ? ORDER BY t.closed_at DESC, t.id DESC`,
        q.from,
        q.to,
      );
    }
    const escaped = search.replace(/[\\%_]/g, (c) => `\\${c}`);
    return this.all(
      `WHERE t.status = 'done-auto' AND t.closed_at >= ? AND t.closed_at < ? AND t.name LIKE '%' || ? || '%' ESCAPE '\\'
       ORDER BY t.closed_at DESC, t.id DESC`,
      q.from,
      q.to,
      escaped,
    );
  }

  listMatching(q: { statuses?: readonly TaskStatus[]; search?: string | null; limit: number }): TaskRecord[] {
    if (!Number.isInteger(q.limit) || q.limit < 1 || q.limit > 101) {
      throw new InvalidTaskInputError(`limit must be a whole number from 1 to 101, got ${q.limit}`);
    }
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (q.statuses !== undefined) {
      if (q.statuses.length === 0) return [];
      clauses.push(`t.status IN (${q.statuses.map(() => '?').join(', ')})`);
      params.push(...q.statuses);
    }
    const search = q.search ?? '';
    if (search !== '') {
      clauses.push(`t.name LIKE '%' || ? || '%' ESCAPE '\\'`);
      params.push(search.replace(/[\\%_]/g, (c) => `\\${c}`));
    }
    const where = clauses.length === 0 ? '' : `WHERE ${clauses.join(' AND ')} `;
    return this.all(`${where}ORDER BY t.updated_at DESC, t.id DESC LIMIT ?`, ...params, q.limit);
  }

  listRunnable(): TaskRecord[] {
    return this.all(`WHERE t.status = 'new' AND t.approved = 1 ORDER BY t.created_at, t.id`);
  }

  listOpen(job?: JobKey): TaskRecord[] {
    if (job === undefined) return this.all(`WHERE ${OPEN_SQL} ORDER BY t.created_at, t.id`);
    return this.all(`WHERE ${OPEN_SQL} AND t.job = ? ORDER BY t.created_at, t.id`, job);
  }

  isAwaitingApproval(t: TaskRecord): boolean {
    return t.created_by === 'agent' && !t.approved && t.status === 'new';
  }
}
