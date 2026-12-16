import { formatMrRef, parseMrRef } from '../../actions/refs.js';
import { hasConflict, mergeStatusSettled, mrDetail, openMrsByAuthor } from '../../gitlab/queries.js';
import type { MR } from '../../gitlab/types.js';
import { systemClock } from '../../scheduler/clock.js';
import type { Clock, Finding, Precheck, PrecheckContext } from '../../scheduler/types.js';
import { attemptRebases } from './attempt.js';
import { orderByParents, parentRefs } from './order.js';

export interface RebasesDeps {
  sleep: Clock['sleep'];
}

const MR_GONE = 'The merge request is no longer open.';
const NO_CONFLICT = 'GitLab no longer reports a conflict on this merge request.';
export const UNSETTLED_LIMIT_MS = 60 * 60 * 1000;
const UNSETTLED_PREFIX = 'unsettled:';
const UNSETTLED_NOTE =
  'GitLab has reported a conflict on this merge request for over an hour without finishing its merge status check. Open the merge request to nudge GitLab, then look at it; Friday does not rebase on an unconfirmed conflict.';
const INTERRUPTED = "Friday's earlier rebase attempt was interrupted; it tries again now.";

interface Candidate {
  ref: string;
  mr: MR;
}

function unsettledSince(value: string | null | undefined, sha: string): number | null {
  if (value === null || value === undefined) return null;
  const [markedSha, at] = value.split('|');
  if (markedSha !== sha || at === undefined) return null;
  const t = Date.parse(at);
  return Number.isNaN(t) ? null : t;
}

function stuckReported(ctx: PrecheckContext, ref: string, sha: string): boolean {
  return ctx.store.handled.get('rebases', `${UNSETTLED_PREFIX}reported:${ref}`)?.value === sha;
}

export function createRebasesPrecheck(deps: Partial<RebasesDeps> = {}): Precheck {
  const sleep: Clock['sleep'] = deps.sleep ?? ((ms, signal) => systemClock.sleep(ms, signal));
  return async (ctx) => {
    for (const task of ctx.store.tasks.listOpen('rebases')) {
      if (task.parent_handle !== null || task.status !== 'in progress') continue;
      if (ctx.store.tasks.children(task.handle).some((c) => c.closed_at === null)) continue;
      ctx.store.tasks.requeue(task.handle, INTERRUPTED);
    }

    const openRefs = new Set<string>();
    const unsettled = new Set<string>();
    const candidates: Candidate[] = [];
    const parents = new Map<string, readonly string[]>();
    for (const repo of ctx.repos) {
      ctx.signal.throwIfAborted();
      const listed = await openMrsByAuthor(ctx.gitlab, repo.project, ctx.me.id);
      const mine: MR[] = [];
      for (const l of listed) {
        ctx.signal.throwIfAborted();
        mine.push(mergeStatusSettled(l) ? l : await mrDetail(ctx.gitlab, repo.project, l.iid));
      }
      for (const mr of mine) openRefs.add(formatMrRef({ project: repo.project, iid: mr.iid }));
      for (const mr of mine) {
        const ref = formatMrRef({ project: repo.project, iid: mr.iid });
        const marker = UNSETTLED_PREFIX + ref;
        if (mergeStatusSettled(mr)) {
          ctx.store.handled.clear('rebases', marker);
          continue;
        }
        unsettled.add(ref);
        if (!hasConflict(mr)) {
          ctx.store.handled.clear('rebases', marker);
          continue;
        }
        const first = unsettledSince(ctx.store.handled.get('rebases', marker)?.value, mr.sha);
        if (first === null) {
          ctx.store.handled.mark('rebases', marker, `${mr.sha}|${ctx.now.toISOString()}`);
        } else if (ctx.now.getTime() - first >= UNSETTLED_LIMIT_MS) {
          const open = ctx.store.tasks.openFor('rebases', ref);
          if (open === undefined && !stuckReported(ctx, ref, mr.sha)) {
            const t = ctx.store.tasks.create({ job: 'rebases', ref, subject: mr.title, created_by: 'job' });
            ctx.store.tasks.escalate(t.handle, UNSETTLED_NOTE);
            ctx.store.handled.mark('rebases', `${UNSETTLED_PREFIX}reported:${ref}`, mr.sha);
            continue;
          }
          if (open?.status === 'new' && !stuckReported(ctx, ref, mr.sha)) {
            ctx.store.tasks.escalate(open.handle, UNSETTLED_NOTE);
            ctx.store.handled.mark('rebases', `${UNSETTLED_PREFIX}reported:${ref}`, mr.sha);
            continue;
          }
          if (open === undefined) continue;
        }
        ctx.log.info(
          `skipped ${ref}: GitLab is still checking its merge status (${mr.detailed_merge_status}); looking again next cycle`,
        );
      }
      for (const mr of mine.filter((m) => mergeStatusSettled(m) && hasConflict(m))) {
        const ref = formatMrRef({ project: repo.project, iid: mr.iid });
        candidates.push({ ref, mr });
        parents.set(ref, parentRefs(mr, repo.project, mine));
      }
    }

    const findings: Finding[] = [];
    const busy = new Set<string>();
    const found = new Set<string>();
    for (const { ref, mr } of orderByParents(candidates, parents, ctx.log)) {
      const open = ctx.store.tasks.openFor('rebases', ref);
      if (open?.status === 'in progress') {
        busy.add(ref);
        continue;
      }
      found.add(ref);
      findings.push({
        ref,
        subject: mr.title,
        description: `Rebase "${mr.title}" (${mr.source_branch}) onto ${mr.target_branch}. GitLab reports a conflict.`,
        facts: `GitLab reports a conflict between ${mr.source_branch} at ${mr.sha.slice(0, 8)} and ${mr.target_branch}. ${mr.web_url}`,
        values: {
          mr_url: mr.web_url,
          source_branch: mr.source_branch,
          target_branch: mr.target_branch,
          last_seen_sha: mr.sha,
        },
        seen: {
          key: ref,
          value: open?.status === 'new' ? `${mr.sha}|pending:${ctx.now.toISOString()}` : mr.sha,
        },
      });
    }

    const scanned = new Set(ctx.repos.map((r) => r.project));
    for (const m of ctx.store.handled.withPrefix(UNSETTLED_PREFIX)) {
      if (m.job !== 'rebases') continue;
      const ref = m.key.slice(
        m.key.startsWith(`${UNSETTLED_PREFIX}reported:`)
          ? `${UNSETTLED_PREFIX}reported:`.length
          : UNSETTLED_PREFIX.length,
      );
      const parsed = parseMrRef(ref);
      if (parsed !== null && scanned.has(parsed.project) && !openRefs.has(ref))
        ctx.store.handled.clear('rebases', m.key);
    }
    for (const task of ctx.store.tasks.listOpen('rebases')) {
      if (task.parent_handle !== null || task.status !== 'new') continue;
      if (busy.has(task.ref) || found.has(task.ref) || unsettled.has(task.ref)) continue;
      const parsed = parseMrRef(task.ref);
      if (parsed === null || !scanned.has(parsed.project)) continue;
      const note = openRefs.has(task.ref) ? NO_CONFLICT : MR_GONE;
      ctx.store.tasks.close(task.handle, 'done-auto', { note });
      ctx.log.info(`closed "${task.name}": ${note}`);
    }

    return {
      findings,
      after: (recorded, c) => attemptRebases({ sleep, parents }, recorded, c),
    };
  };
}

export const rebasesPrecheck: Precheck = createRebasesPrecheck();
