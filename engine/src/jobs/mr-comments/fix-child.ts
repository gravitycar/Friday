import type { McpFixRequest } from '../../api/contract.js';
import { encodePromptValues, promptValues } from '../../runs/prompt.js';
import type { Store, TaskRecord } from '../../store/index.js';
import { MAX_THREADS_PER_TASK } from './threads.js';

export const FIX_LABEL = 'Fix threads';
export const MAX_PLAN_CHARS = 4_000;

export class InvalidFixRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidFixRequestError';
  }
}

export function createFixChild(store: Store, parent: TaskRecord, fix: McpFixRequest): TaskRecord {
  if (parent.job !== 'mr-comments' || parent.parent_handle !== null) {
    throw new InvalidFixRequestError('only a top-level MR Comments task can ask for a fix task');
  }
  const values = promptValues(parent);
  if (values['role'] !== 'sort') throw new InvalidFixRequestError('only a sort run can ask for a fix task');
  if (store.tasks.children(parent.handle).some((c) => c.closed_at === null)) {
    throw new InvalidFixRequestError('this task already has an open fix task');
  }
  if (fix.threads.length < 1 || fix.threads.length > MAX_THREADS_PER_TASK) {
    throw new InvalidFixRequestError(`a fix request names 1 to ${MAX_THREADS_PER_TASK} threads`);
  }
  const allowed = new Set((values['thread_ids'] ?? '').split(',').filter((id) => id !== ''));
  const seen = new Set<string>();
  for (const t of fix.threads) {
    if (!allowed.has(t.thread))
      throw new InvalidFixRequestError(`thread ${t.thread} is not one of this task's threads`);
    if (seen.has(t.thread)) throw new InvalidFixRequestError(`thread ${t.thread} is named twice`);
    seen.add(t.thread);
    const plan = t.plan.trim();
    if (plan === '' || Array.from(plan).length > MAX_PLAN_CHARS) {
      throw new InvalidFixRequestError(`the plan for thread ${t.thread} must be 1 to ${MAX_PLAN_CHARS} characters`);
    }
  }
  return store.tasks.create({
    job: 'mr-comments',
    ref: parent.ref,
    label: FIX_LABEL,
    subject: fix.summary,
    parent: parent.handle,
    description: `Fixes for ${fix.threads.length} review thread(s), asked for by ${parent.name}.`,
    prompt: encodePromptValues({
      ...values,
      role: 'fix',
      thread_ids: fix.threads.map((t) => t.thread).join(','),
      fix_plan: fix.threads.map((t) => `Thread ${t.thread}:\n${t.plan.trim()}`).join('\n\n'),
    }),
    created_by: 'job',
    run_host: 'bartleby',
  });
}
