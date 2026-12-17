import { seenStored } from '../../scheduler/findings.js';
import { parseMrRef } from '../../actions/refs.js';
import { hasConflict, mergeStatusSettled, mrDetail } from '../../gitlab/queries.js';
import { promptValues } from '../../runs/prompt.js';
import type { Clock, PrecheckContext, RecordedFinding } from '../../scheduler/types.js';
import type { TaskRecord } from '../../store/index.js';
import { createConflictChild } from './conflict-child.js';

export const REBASE_POLL_MS = 3_000;
export const REBASE_MAX_POLLS = 20;
export const MAX_WAVES = 3;

export interface AttemptDeps {
  sleep: Clock['sleep'];
  parents: ReadonlyMap<string, readonly string[]>;
}

interface Started {
  task: TaskRecord;
  lastSeen: string;
  polls: number;
  settled: boolean;
}

const NO_CONFLICT_NOTE = 'GitLab no longer reports a conflict.';

const STILL_CHECKING_NOTE = 'GitLab is still checking the merge status; trying again next cycle.';

const DRY_RUN_NOTE =
  "Dry-run: Friday did not start GitLab's rebase, so the conflict task shows what Friday would push.";

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function short(sha: string): string {
  return sha.slice(0, 8);
}

export async function attemptRebases(
  d: AttemptDeps,
  recorded: readonly RecordedFinding[],
  ctx: PrecheckContext,
): Promise<void> {
  const { store } = ctx;
  let pending = recorded.map((r) => r.task).filter((t) => t.status === 'new' && t.parent_handle === null);
  const touched = new Set<string>();
  let firstError: unknown = null;
  let failed = false;

  const blockers = (t: TaskRecord): TaskRecord[] =>
    (d.parents.get(t.ref) ?? []).flatMap((p) => {
      const open = store.tasks.openFor('rebases', p);
      return open === undefined || open.handle === t.handle ? [] : [open];
    });

  const requeueIfWorking = (handle: string, message: string): void => {
    const now = store.tasks.find(handle);
    if (now === undefined || now.closed_at !== null || now.status !== 'in progress') return;
    if (store.tasks.children(handle).some((c) => c.closed_at === null)) return;
    store.tasks.requeue(handle, message);
  };

  const fail = (t: TaskRecord, err: unknown): void => {
    if (!failed) firstError = err;
    failed = true;
    requeueIfWorking(t.handle, `Friday's rebase attempt stopped: ${describe(err)}; it tries again on the next cycle.`);
  };

  const start = async (t: TaskRecord): Promise<Started | null> => {
    ctx.signal.throwIfAborted();
    touched.add(t.handle);
    store.tasks.markInProgress(t.handle);
    const values = promptValues(t);
    const lastSeen = values['last_seen_sha'] ?? '';
    store.handled.mark('rebases', `seen:${t.ref}`, seenStored(ctx.job.settings.mode, lastSeen));
    const mrRef = parseMrRef(t.ref);
    if (mrRef === null) throw new Error(`${t.ref} is not a merge request ref`);
    const fresh = await mrDetail(ctx.gitlab, mrRef.project, mrRef.iid);
    if (fresh.state === 'opened') {
      if (fresh.sha === lastSeen && !mergeStatusSettled(fresh)) {
        store.tasks.requeue(t.handle, STILL_CHECKING_NOTE);
        return null;
      }
      if (fresh.sha !== lastSeen || !hasConflict(fresh)) {
        store.tasks.close(t.handle, 'done-auto', { note: NO_CONFLICT_NOTE });
        return null;
      }
    }
    const outcome = await ctx.gate.request(
      { task: t.handle, runId: null, origin: 'engine' },
      { action: 'rebase_mr', ref: t.ref },
    );
    if (outcome.result === 'refused') {
      store.tasks.escalate(t.handle, `Friday could not start GitLab's rebase: ${outcome.reason ?? 'refused'}`);
      return null;
    }
    if (outcome.result === 'would') {
      createConflictChild(store, t, lastSeen, DRY_RUN_NOTE);
      return null;
    }
    return { task: t, lastSeen, polls: 0, settled: false };
  };

  const poll = async (started: Started[]): Promise<void> => {
    while (started.some((s) => !s.settled)) {
      await d.sleep(REBASE_POLL_MS, ctx.signal);
      ctx.signal.throwIfAborted();
      for (const s of started) {
        if (s.settled) continue;
        try {
          const ref = parseMrRef(s.task.ref);
          if (ref === null) throw new Error(`${s.task.ref} is not a merge request ref`);
          const m = await mrDetail(ctx.gitlab, ref.project, ref.iid, { includeRebaseInProgress: true });
          if (m.rebase_in_progress === true) {
            s.polls++;
            if (s.polls >= REBASE_MAX_POLLS) {
              s.settled = true;
              store.tasks.escalate(
                s.task.handle,
                "GitLab's rebase did not finish within 60 seconds. Check the merge request; Friday tries again when its head changes.",
              );
            }
            continue;
          }
          s.settled = true;
          if (m.sha !== s.lastSeen) {
            store.tasks.close(s.task.handle, 'done-auto', {
              note: `GitLab rebased ${m.source_branch} onto ${m.target_branch}; the head is now ${short(m.sha)}.`,
            });
          } else {
            createConflictChild(
              store,
              s.task,
              m.sha,
              `GitLab's rebase failed: ${m.merge_error ?? 'GitLab gave no reason'}.`,
            );
          }
        } catch (err) {
          if (ctx.signal.aborted) throw err;
          s.settled = true;
          fail(s.task, err);
        }
      }
    }
  };

  try {
    for (let wave = 0; wave < MAX_WAVES; wave++) {
      const ready = pending.filter((t) => blockers(t).length === 0);
      if (ready.length === 0) break;
      const started: Started[] = [];
      for (const t of ready) {
        try {
          const s = await start(t);
          if (s !== null) started.push(s);
        } catch (err) {
          if (ctx.signal.aborted) throw err;
          fail(t, err);
        }
      }
      await poll(started);
      const readyHandles = new Set(ready.map((t) => t.handle));
      pending = pending.filter((t) => !readyHandles.has(t.handle));
    }
  } catch (err) {
    for (const handle of touched) {
      requeueIfWorking(handle, "Friday's rebase attempt was interrupted; it tries again on the next cycle.");
    }
    throw err;
  }

  for (const t of pending) {
    const now = store.tasks.find(t.handle);
    if (now === undefined || now.closed_at !== null || now.status !== 'new') continue;
    const waiting = blockers(t);
    store.tasks.appendNote(
      t.handle,
      waiting.length > 0
        ? `Waits for ${waiting.map((b) => b.name).join(', ')} to finish first. Friday tries again on its next cycle.`
        : 'Friday ran out of time in this cycle and tries again on its next one.',
    );
  }

  if (failed) throw firstError as Error;
}
