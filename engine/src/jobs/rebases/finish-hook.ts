import type { FinishHook } from '../../handback/processor.js';

export class RebaseNotPushedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RebaseNotPushedError';
  }
}

export function rebasesFinishHook(): FinishHook {
  return (child, outcomes) => {
    if (child.parent_handle === null) return Promise.resolve();
    const pushed = outcomes.some(
      (o) => o.action === 'force_push_branch' && (o.result === 'done' || o.result === 'would'),
    );
    if (!pushed) {
      return Promise.reject(
        new RebaseNotPushedError('the conflict task reported done-auto but handed back no rebased branch'),
      );
    }
    return Promise.resolve();
  };
}
