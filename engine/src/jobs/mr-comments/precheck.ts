import { formatMrRef, parseMrRef } from '../../actions/refs.js';
import { discussions, openMrsByAuthor } from '../../gitlab/queries.js';
import { modeSuffix } from '../../scheduler/mode-marker.js';
import type { Finding, Precheck } from '../../scheduler/types.js';
import type { Store } from '../../store/index.js';
import { threadMarkerKey, formatThreads, MAX_THREADS_PER_TASK, waitingThread, type WaitingThread } from './threads.js';

export const THREADS_SUBJECT = 'review threads';

const MR_GONE = 'The merge request is no longer open.';
const NOTHING_WAITING =
  'No thread on this merge request waits on Friday any more: it was resolved, answered, or Mike replied.';

function markerNote(value: string | null): { note: number; handle: string; live: boolean } | null {
  if (value === null) return null;
  const parts = value.split(' ');
  if (parts.length < 2) return null;
  const note = Number(parts[0]);
  return Number.isInteger(note) ? { note, handle: parts[1] ?? '', live: parts[2] === 'live' } : null;
}

function hasOpenChild(store: Store, handle: string): boolean {
  return store.tasks.children(handle).some((c) => c.closed_at === null);
}

function placeOf(t: WaitingThread): string {
  if (t.file === null) return 'the merge request';
  return `${t.file}${t.line === null ? '' : `:${t.line}`}`;
}

export const mrCommentsPrecheck: Precheck = async (ctx) => {
  const findings: Finding[] = [];
  const taken = new Map<string, WaitingThread[]>();
  const openRefs = new Set<string>();
  const busy = new Set<string>();
  const found = new Set<string>();

  for (const repo of ctx.repos) {
    ctx.signal.throwIfAborted();
    const mrs = await openMrsByAuthor(ctx.gitlab, repo.project, ctx.me.id);
    for (const mr of mrs) {
      ctx.signal.throwIfAborted();
      const ref = formatMrRef({ project: repo.project, iid: mr.iid });
      openRefs.add(ref);
      const open = ctx.store.tasks.openFor('mr-comments', ref);
      if (open !== undefined && (open.status === 'in progress' || hasOpenChild(ctx.store, open.handle))) {
        busy.add(ref);
        continue;
      }
      const waiting = (await discussions(ctx.gitlab, repo.project, mr.iid))
        .map((d) => waitingThread(d, ctx.me, repo))
        .filter((t): t is WaitingThread => t !== null);
      const take = waiting.filter((t) => {
        const marker = markerNote(ctx.store.handled.get('mr-comments', threadMarkerKey(ref, t.thread))?.value ?? null);
        if (marker === null || marker.note < t.waitingNote.id) return true;
        if (!marker.live && ctx.job.settings.mode === 'live') return true;
        return open?.status === 'new' && marker.handle === open.handle;
      });
      if (take.length === 0) continue;
      const chosen = take.sort((a, b) => a.waitingNote.id - b.waitingNote.id).slice(0, MAX_THREADS_PER_TASK);
      taken.set(ref, chosen);
      found.add(ref);
      const escalated = open?.status === 'needs feedback' ? `${open.handle}|` : '';
      findings.push({
        ref,
        subject: THREADS_SUBJECT,
        description: `Review threads on "${mr.title}".`,
        facts: `${chosen.length} thread(s) wait on Friday: ${chosen.map((t) => `${t.waitingNote.author.username} on ${placeOf(t)}`).join('; ')}. ${mr.web_url}`,
        values: {
          mr_url: mr.web_url,
          head_sha: mr.sha,
          source_branch: mr.source_branch,
          target_branch: mr.target_branch,
          role: 'sort',
          threads: formatThreads(chosen, ctx.me, repo),
          thread_ids: chosen.map((t) => t.thread).join(','),
          fix_plan: 'none',
        },
        seen: { key: ref, value: `${escalated}${chosen.map((t) => `${t.thread}:${t.waitingNote.id}`).join(',')}` },
      });
    }
  }

  const scanned = new Set(ctx.repos.map((r) => r.project));
  for (const task of ctx.store.tasks.listOpen('mr-comments')) {
    if (task.parent_handle !== null || task.status !== 'new') continue;
    if (busy.has(task.ref) || found.has(task.ref)) continue;
    const parsed = parseMrRef(task.ref);
    if (parsed === null || !scanned.has(parsed.project)) continue;
    const note = openRefs.has(task.ref) ? NOTHING_WAITING : MR_GONE;
    ctx.store.tasks.close(task.handle, 'done-auto', { note });
    ctx.log.info(`closed "${task.name}": ${note}`);
  }

  return {
    findings,
    after: (recorded, c) => {
      for (const r of recorded) {
        if (r.task.status !== 'new') continue;
        for (const t of taken.get(r.finding.ref) ?? []) {
          c.store.handled.mark(
            'mr-comments',
            threadMarkerKey(r.finding.ref, t.thread),
            `${t.waitingNote.id} ${r.task.handle}${modeSuffix(c.job.settings.mode)}`,
          );
        }
      }
      return Promise.resolve();
    },
  };
};
