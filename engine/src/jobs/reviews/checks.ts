import type { JobActionCheck } from '../../actions/types.js';
import type { OutwardAction } from '../../api/contract.js';
import { promptValues } from '../../runs/prompt.js';

export const COMMENTS_POST_REFUSAL = 'a comments-only recheck posts nothing on the merge request';

const refuseInCommentsScope: JobActionCheck = (_req, _prepared, env) => {
  let scope: string | undefined;
  try {
    scope = promptValues(env.task)['review_scope'];
  } catch {
    return Promise.resolve("the task's review scope cannot be read, so nothing can be posted");
  }
  return Promise.resolve(scope === 'comments' ? COMMENTS_POST_REFUSAL : null);
};

export const reviewsChecks: Partial<Record<OutwardAction, JobActionCheck>> = {
  post_review_note: refuseInCommentsScope,
  post_mr_comment: refuseInCommentsScope,
};
