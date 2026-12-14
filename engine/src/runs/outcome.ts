import type { ExecResult } from '../exec.js';
import type { RunOutcome, Store } from '../store/index.js';
import { RunLaunchError } from './errors.js';
import type { StreamSummary } from './stream.js';

export const NO_REPORT_NOTE = 'The run ended without a report.';

export type StopReason = 'stop' | 'cancelled' | 'shutdown';

export interface RunEnd {
  exec: ExecResult;
  summary: StreamSummary;
  reported: boolean;
  initProblems: string[] | null;
  stopReason: StopReason | null;
  budgetUsd: number;
  timeoutMs: number;
  stderrTail: string;
}

export interface OutcomeDecision {
  outcome: RunOutcome;
  detail: string | null;
  taskNote: string | null;
  taskAction: 'none' | 'escalate' | 'requeue';
}

function failure(note: string): OutcomeDecision {
  return { outcome: 'failed', detail: note, taskNote: note, taskAction: 'escalate' };
}

function resetText(at: Date | null): string {
  if (at === null) return 'in about an hour';
  return at.toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' });
}

function failureDetail(e: RunEnd): string {
  const { exec, summary } = e;
  if (exec.timedOut) return `The run timed out after ${Math.round(e.timeoutMs / 60_000)} minutes.`;
  if (exec.overflowed) return 'Claude produced more output than the engine allows.';
  if (exec.spawnError !== undefined) return `Claude could not be started: ${exec.spawnError}.`;
  const text = summary.result?.text.trim();
  if (text) return text.slice(0, 300);
  if (e.stderrTail.trim() !== '') return e.stderrTail.trim().slice(0, 300);
  return `Claude exited with code ${exec.code}.`;
}

export function decideOutcome(e: RunEnd): OutcomeDecision {
  const { summary, exec } = e;
  if (e.initProblems !== null && e.initProblems.length > 0)
    return failure(`The run did not start safely: ${e.initProblems.join(' ')}`);
  if (e.stopReason === 'shutdown') throw new RunLaunchError('A run stopped for shutdown has no outcome to decide.');
  if (e.reported) return { outcome: 'reported', detail: null, taskNote: null, taskAction: 'none' };
  if (e.stopReason === 'stop')
    return { outcome: 'stopped', detail: 'Stopped by Mike.', taskNote: 'Stopped by Mike.', taskAction: 'escalate' };
  if (e.stopReason === 'cancelled')
    return { outcome: 'stopped', detail: 'The task was cancelled.', taskNote: null, taskAction: 'none' };
  if (summary.usageLimit !== null) {
    if (summary.usageLimit.kind === 'timed') {
      const note = `Waiting for Claude's usage limit to reset at ${resetText(summary.usageLimit.resetsAt)}.`;
      return { outcome: 'usage_limit', detail: note, taskNote: note, taskAction: 'requeue' };
    }
    const note = 'Claude reported that it needs usage credits or a higher spend limit.';
    return { outcome: 'usage_limit', detail: note, taskNote: note, taskAction: 'escalate' };
  }
  const result = summary.result;
  if (result?.subtype === 'error_max_budget_usd' || result?.terminalReason === 'budget_exhausted') {
    const spent = result.costUsd === null ? 'an unknown amount' : `$${result.costUsd.toFixed(2)}`;
    const note = `The run hit its $${e.budgetUsd} budget cap after spending ${spent}.`;
    return { outcome: 'budget_cap', detail: note, taskNote: note, taskAction: 'escalate' };
  }
  if (summary.init === null && (result !== null || exec.code === 0))
    return failure(`${NO_REPORT_NOTE} Claude sent no start-up event, so the run's plugins could not be checked.`);
  if (exec.code === 0 && result !== null && !result.isError && !exec.timedOut)
    return { outcome: 'no_report', detail: NO_REPORT_NOTE, taskNote: NO_REPORT_NOTE, taskAction: 'escalate' };
  return failure(`${NO_REPORT_NOTE} ${failureDetail(e)}`);
}

export function applyOutcome(store: Store, handle: string, runId: number, e: RunEnd, d: OutcomeDecision): void {
  store.transaction(() => {
    store.runs.end(runId, {
      outcome: d.outcome,
      cost_usd: e.summary.result?.costUsd ?? null,
      session_id: e.summary.sessionId,
      detail: d.detail,
    });
    if (d.taskAction === 'none' || d.taskNote === null) return;
    const task = store.tasks.find(handle);
    if (!task || task.closed_at !== null) return;
    if (d.taskAction === 'requeue') store.tasks.requeue(handle, d.taskNote);
    else store.tasks.escalate(handle, d.taskNote);
  });
}
