import { formatMrRef, parseMrRef } from '../../actions/refs.js';
import { GitLabHttpError, GitLabNotFoundError } from '../../gitlab/errors.js';
import type { GitLabReader } from '../../gitlab/client.js';
import { mrDetail, openMrsAsReviewer, projectPath } from '../../gitlab/queries.js';
import type { GitLabUser, MR } from '../../gitlab/types.js';
import type { Finding, Precheck } from '../../scheduler/types.js';
import type { RepoConfig } from '../../settings/engine-settings.js';
import type { TaskRecord } from '../../store/index.js';
import { alreadySeen } from '../../scheduler/findings.js';
import { fetchDiscussionsFingerprint } from './discussions.js';
import {
  commentWatchKey,
  commentWatchValue,
  commentsSeenKey,
  lastReviewedKey,
  openResultItem,
  readCommentWatch,
  type ResultItem,
} from './markers.js';

export function qualifies(mr: MR, me: GitLabUser, repo: RepoConfig): boolean {
  if (mr.state !== 'opened' || mr.draft) return false;
  if (!mr.reviewers.some((r) => r.id === me.id)) return false;
  return mr.author.id !== me.id || repo.test_only;
}

export async function reviewBase(
  gl: GitLabReader,
  project: string,
  last: string | null,
  head: string,
): Promise<string> {
  if (last === null) return 'none';
  try {
    const found = await gl.get<{ id: string }>(
      `projects/${projectPath(project)}/repository/merge_base?refs[]=${last}&refs[]=${head}`,
    );
    return found.id === last ? last : 'none';
  } catch (err) {
    if (err instanceof GitLabNotFoundError || (err instanceof GitLabHttpError && err.status === 400)) return 'none';
    throw err;
  }
}

const NO_LONGER_OPEN =
  'Friday no longer finds this merge request open for your review: it was merged, closed, made a draft, or you are no longer a reviewer.';

export const reviewsPrecheck: Precheck = async (ctx) => {
  const findings: Finding[] = [];
  const qualifying = new Set<string>();
  const staleItems: { task: TaskRecord; head: string }[] = [];
  const dryItems: TaskRecord[] = [];
  const commentItems: TaskRecord[] = [];
  const scanned = new Set<string>();

  for (const repo of ctx.repos) {
    ctx.signal.throwIfAborted();
    scanned.add(repo.project);
    const mrs = (await openMrsAsReviewer(ctx.gitlab, repo.project, ctx.me.id)).filter((mr) =>
      qualifies(mr, ctx.me, repo),
    );
    for (const listed of mrs) {
      ctx.signal.throwIfAborted();
      const ref = formatMrRef({ project: repo.project, iid: listed.iid });
      qualifying.add(ref);
      const open = ctx.store.tasks.openFor('reviews', ref);
      if (open?.status === 'in progress') continue;
      const item = openResultItem(ctx.store, ref);
      let current: ResultItem | null = null;
      if (item !== null) {
        if (item.headSha === listed.sha) {
          if (item.mode === 'live' || ctx.job.settings.mode !== 'live') current = item;
          else dryItems.push(item.task);
        } else {
          staleItems.push({ task: item.task, head: listed.sha });
        }
      }
      const watch = readCommentWatch(ctx.store, ref);
      const busy = open !== undefined && open.handle !== current?.task.handle;
      if (
        watch !== null &&
        !busy &&
        watch.headSha === listed.sha &&
        (watch.mode === 'live' || ctx.job.settings.mode !== 'live') &&
        (watch.state === 'waiting' || current !== null)
      ) {
        const fingerprint = await fetchDiscussionsFingerprint(ctx.gitlab, repo.project, listed.iid);
        if (fingerprint !== watch.fingerprint) {
          const seenValue = `${watch.headSha}:comments:${fingerprint}`;
          const stored = ctx.store.handled.get('reviews', `seen:${commentsSeenKey(ref)}`)?.value;
          if (alreadySeen(stored, ctx.job.settings.mode, seenValue)) {
            ctx.store.handled.mark(
              'reviews',
              commentWatchKey(ref),
              commentWatchValue(watch.state, watch.headSha, fingerprint, watch.mode),
            );
            ctx.log.info(`${ref}: the recheck of these comments already ran or failed, so Friday watches from here`);
          } else {
            const detail = await mrDetail(ctx.gitlab, repo.project, listed.iid);
            if (detail.diff_refs !== null && detail.diff_refs.head_sha === detail.sha && detail.sha === watch.headSha) {
              const short = detail.sha.slice(0, 8);
              const lastSha = ctx.store.handled.get('reviews', lastReviewedKey(ref))?.value ?? null;
              if (current !== null) commentItems.push(current.task);
              findings.push({
                ref,
                subject: detail.title.trim() || 'merge request',
                description: `Recheck of the other reviewers' comments on "${detail.title}" at ${short}, by ${detail.author.username}.`,
                facts: `Comments changed at head ${short}; Friday re-judges whether the other reviewers' threads are addressed. ${detail.web_url}`,
                values: {
                  mr_url: detail.web_url,
                  head_sha: detail.sha,
                  last_reviewed_sha: await reviewBase(ctx.gitlab, repo.project, lastSha, detail.sha),
                  base_sha: detail.diff_refs.base_sha,
                  target_branch: detail.target_branch,
                  review_scope: 'comments',
                },
                seen: { key: commentsSeenKey(ref), value: seenValue },
              });
              continue;
            }
          }
        }
      }
      if (current !== null) continue;
      const last = ctx.store.handled.get('reviews', lastReviewedKey(ref))?.value ?? null;
      if (last === listed.sha) continue;
      const detail = await mrDetail(ctx.gitlab, repo.project, listed.iid);
      if (detail.diff_refs === null || detail.diff_refs.head_sha !== detail.sha) {
        ctx.log.info(`skipped ${ref}: GitLab has not computed the diff for ${detail.sha.slice(0, 8)} yet`);
        continue;
      }
      const base = await reviewBase(ctx.gitlab, repo.project, last, detail.sha);
      const short = detail.sha.slice(0, 8);
      findings.push({
        ref,
        subject: detail.title.trim() || 'merge request',
        description: `Review of "${detail.title}" at ${short}, by ${detail.author.username}.`,
        facts: `Head ${short} needs a review${base === 'none' ? '' : ` of the commits since ${base.slice(0, 8)}`}. ${detail.web_url}`,
        values: {
          mr_url: detail.web_url,
          head_sha: detail.sha,
          last_reviewed_sha: base,
          base_sha: detail.diff_refs.base_sha,
          target_branch: detail.target_branch,
          review_scope: 'full',
        },
        seen: { key: ref, value: detail.sha },
      });
    }
  }

  for (const { task, head } of staleItems) {
    ctx.store.tasks.cancel(
      task.handle,
      `New commits landed (head ${head.slice(0, 8)}), so Friday cancelled this item and is reviewing the new head.`,
    );
  }
  for (const task of commentItems) {
    ctx.store.tasks.cancel(
      task.handle,
      "New comments arrived on the merge request, so Friday cancelled this item and is checking whether the other reviewers' comments are addressed.",
    );
  }
  for (const task of dryItems) {
    ctx.store.tasks.cancel(
      task.handle,
      'Friday is now posting reviews live, so it is reviewing this commit again for real.',
    );
  }
  for (const task of ctx.store.tasks.listOpen('reviews')) {
    if (task.parent_handle !== null || qualifying.has(task.ref)) continue;
    const parsed = parseMrRef(task.ref);
    if (parsed === null || !scanned.has(parsed.project)) continue;
    const isResultItem = openResultItem(ctx.store, task.ref)?.task.handle === task.handle;
    if (task.status !== 'new' && !isResultItem) continue;
    ctx.store.tasks.close(task.handle, 'done-auto', { note: NO_LONGER_OPEN });
    ctx.log.info(`closed "${task.name}": ${NO_LONGER_OPEN}`);
  }

  return { findings };
};
