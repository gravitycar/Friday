import type { Logger } from '../log.js';
import { ClosedTaskError } from '../store/errors.js';
import type { Store } from '../store/index.js';

export const RETRY_NOTE = 'The engine restarted while this task was running. Friday will run it once more.';
export const RETRY_FAILED_NOTE = "The engine restarted during this task's retry too, so Friday stopped retrying it.";

export function recoverInterruptedRuns(store: Store, log: Logger): { requeued: string[]; escalated: string[] } {
  const requeued: string[] = [];
  const escalated: string[] = [];
  for (const run of store.runs.markInterrupted()) {
    try {
      if (run.is_retry) {
        store.tasks.escalate(run.task_handle, RETRY_FAILED_NOTE);
        escalated.push(run.task_handle);
      } else {
        store.tasks.requeue(run.task_handle, RETRY_NOTE);
        requeued.push(run.task_handle);
      }
    } catch (err) {
      if (err instanceof ClosedTaskError) continue;
      throw err;
    }
  }
  log.info('interrupted runs recovered', { requeued: requeued.length, escalated: escalated.length });
  return { requeued, escalated };
}
