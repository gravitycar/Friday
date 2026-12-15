import type { Logger } from '../log.js';
import { ClosedTaskError } from '../store/errors.js';
import type { Store } from '../store/index.js';
import { endLeftoverAgents, type OrphanDeps } from './orphans.js';

export const RETRY_NOTE = 'The engine restarted while this task was running. Friday will run it once more.';
export const RETRY_FAILED_NOTE = "The engine restarted during this task's retry too, so Friday stopped retrying it.";

export interface RecoveryResult {
  requeued: string[];
  escalated: string[];
  ended: number;
  bartlebyInterrupted: number;
}

export async function recoverInterruptedRuns(store: Store, log: Logger, orphans: OrphanDeps): Promise<RecoveryResult> {
  const requeued: string[] = [];
  const escalated: string[] = [];
  let ended = 0;
  const open = store.runs.open();
  for (const run of open) {
    if (run.run_key === null) {
      log.info('no process record for an interrupted run', { task: run.task_handle, run: run.id });
      continue;
    }
    try {
      const result = await endLeftoverAgents(
        { task: run.task_handle, run: run.id, runKey: run.run_key, pid: run.pid },
        orphans,
        log,
      );
      ended += result.ended.length;
    } catch (err) {
      log.error('could not look for leftover agents of an interrupted run', {
        task: run.task_handle,
        run: run.id,
        error: String(err),
      });
    }
  }
  const interrupted = store.runs.markInterrupted();
  for (const run of interrupted) {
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
  log.info('interrupted runs recovered', { requeued: requeued.length, escalated: escalated.length, ended });
  return {
    requeued,
    escalated,
    ended,
    bartlebyInterrupted: interrupted.filter((r) => r.host === 'bartleby').length,
  };
}
