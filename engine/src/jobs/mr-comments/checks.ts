import type { JobActionCheck } from '../../actions/types.js';
import type { OutwardAction } from '../../api/contract.js';
import { promptValues } from '../../runs/prompt.js';

const threadAction: JobActionCheck = (req, _prepared, env) => {
  if (env.ctx.origin === 'outbox') {
    return Promise.resolve('the fix task hands back commits only; Friday writes the replies');
  }
  const thread = (req as { thread?: unknown }).thread;
  if (typeof thread !== 'string') {
    return Promise.resolve(req.action === 'award_emoji' ? 'award_emoji needs the thread' : 'the thread is missing');
  }
  let ids: string[];
  try {
    ids = (promptValues(env.task)['thread_ids'] ?? '').split(',');
  } catch {
    return Promise.resolve("the task's thread list cannot be read");
  }
  return Promise.resolve(ids.includes(thread) ? null : `thread ${thread} is not one of this task's threads`);
};

const pushBranch: JobActionCheck = (_req, _prepared, env) =>
  Promise.resolve(env.task.parent_handle === null ? 'push_branch is only for the fix task' : null);

export const mrCommentsChecks: Partial<Record<OutwardAction, JobActionCheck>> = {
  reply_to_thread: threadAction,
  resolve_thread: threadAction,
  award_emoji: threadAction,
  push_branch: pushBranch,
};
