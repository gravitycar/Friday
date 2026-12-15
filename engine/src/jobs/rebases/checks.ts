import type { JobActionCheck } from '../../actions/types.js';
import type { OutwardAction } from '../../api/contract.js';

const rebaseMr: JobActionCheck = (_req, _prepared, env) => {
  if (env.ctx.origin !== 'engine') return Promise.resolve('Friday starts GitLab rebases itself');
  if (env.task.parent_handle !== null) return Promise.resolve('rebase_mr is only for the rebase task itself');
  return Promise.resolve(null);
};

const forcePush: JobActionCheck = (_req, _prepared, env) =>
  Promise.resolve(env.task.parent_handle === null ? 'force_push_branch is only for the conflict task' : null);

export const rebasesChecks: Partial<Record<OutwardAction, JobActionCheck>> = {
  rebase_mr: rebaseMr,
  force_push_branch: forcePush,
};
