import type { TaskRecord } from '../store/index.js';
import type { McpTask, McpTaskDetail, McpTaskLink } from './contract.js';
import { toActionRecord, toRunSummary, toTaskRow, type ViewDeps } from './views.js';

function toMcpTaskLink(t: TaskRecord): McpTaskLink {
  return { name: t.name, status: t.status };
}

export function toMcpTask(v: ViewDeps, t: TaskRecord): McpTask {
  const row = toTaskRow(v, t);
  return {
    name: row.name,
    job: row.job,
    ref: row.ref,
    ref_url: row.ref_url,
    status: row.status,
    created_by: row.created_by,
    awaiting_approval: row.awaiting_approval,
    updated_at: row.updated_at,
    cost_usd: t.cost_usd,
    notes_first_line: row.notes_first_line,
  };
}

export function toMcpTaskDetail(v: ViewDeps, t: TaskRecord, visible?: ReadonlySet<string>): McpTaskDetail {
  const shown = (x: TaskRecord): boolean => visible === undefined || visible.has(x.handle);
  const found = t.parent_handle === null ? undefined : v.store.tasks.find(t.parent_handle);
  const parent = found !== undefined && shown(found) ? found : undefined;
  return {
    task: toMcpTask(v, t),
    description: t.description,
    notes: t.notes,
    parent: parent === undefined ? null : toMcpTaskLink(parent),
    children: v.store.tasks.children(t.handle).filter(shown).map(toMcpTaskLink),
    runs: v.store.runs.forTask(t.handle).map(toRunSummary),
    outward_actions: v.store.actions.forTask(t.handle).map(toActionRecord),
  };
}
