import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { parseMrRef } from '../../actions/refs.js';
import type { GitLabReader } from '../../gitlab/client.js';
import type { Logger } from '../../log.js';
import { snapshotsRoot } from '../../paths.js';
import { expandCommandLines } from '../../permissions/command-lines.js';
import type { JobRunHook } from '../../queue/job-hooks.js';
import { promptValues } from '../../runs/prompt.js';
import { removeSnapshot } from '../../runs/job-snapshot.js';
import type { Store } from '../../store/index.js';
import { jobDefinition } from '../registry.js';
import { fetchDiscussionsFingerprint } from './discussions.js';
import {
  APPROVAL_NAME,
  CHECK_NAME,
  COMMENTS_BUDGET_USD,
  COMMENTS_MODEL,
  commentWatchKey,
  commentWatchValue,
  lastReviewedKey,
  openResultItem,
  resultItemKey,
  resultItemValue,
  type WatchState,
} from './markers.js';
import {
  REVIEWER_PLUGIN_NAME,
  REVIEWER_SKILL,
  ReviewerSkillError,
  findReviewerSkill,
  snapshotReviewerSkill,
  type ReviewerSkillSource,
} from './reviewer-skill.js';
import { resolveReviewerTools, type ReviewerTools } from './tools.js';

export type Verdict = 'ready' | 'waiting' | 'changes' | 'superseded';

const VERDICT_RE = /^Verdict: (ready for approval|waiting on other reviewers' comments|changes needed|superseded)$/;
const VERDICTS: Readonly<Record<string, Verdict>> = {
  'ready for approval': 'ready',
  "waiting on other reviewers' comments": 'waiting',
  'changes needed': 'changes',
  superseded: 'superseded',
};
const BASH_TIMEOUT_MS = '1200000';
const DIFF_SCRIPT = 'review_diff.py';
const COMMAND_INDENT = '       ';

function mrTitle(taskName: string): string {
  const comma = taskName.indexOf(', ');
  return comma < 0 ? taskName : taskName.slice(comma + 2);
}

export function parseVerdict(finishNotes: string): Verdict | null {
  const first = finishNotes.split(/\r?\n/).find((l) => l.trim() !== '');
  const m = first === undefined ? null : VERDICT_RE.exec(first.trim());
  return m === null ? null : (VERDICTS[m[1] as string] ?? null);
}

export interface ReviewsHookDeps {
  store: Store;
  log: Logger;
  findSkill?: () => Promise<ReviewerSkillSource>;
  tools?: () => Promise<ReviewerTools>;
  gitlab?: GitLabReader;
}

export function reviewsRunHook(deps: ReviewsHookDeps): JobRunHook {
  const { store, log } = deps;
  const findSkill = deps.findSkill ?? ((): Promise<ReviewerSkillSource> => findReviewerSkill());
  const tools = deps.tools ?? ((): Promise<ReviewerTools> => resolveReviewerTools());

  const startFingerprints = new Map<string, string>();
  const fingerprintOf = async (ref: string): Promise<string | null> => {
    const mr = parseMrRef(ref);
    if (deps.gitlab === undefined || mr === null) return null;
    try {
      return await fetchDiscussionsFingerprint(deps.gitlab, mr.project, mr.iid);
    } catch (err) {
      log.warn(`could not read the discussions of ${ref}`, { error: String(err) });
      return null;
    }
  };

  return {
    async prepare(req) {
      const mr = parseMrRef(req.task.ref);
      if (mr === null) throw new ReviewerSkillError('A review task needs a merge request ref.');
      const taskValues = promptValues(req.task);
      const scope = taskValues['review_scope'] ?? 'full';
      const started = await fingerprintOf(req.task.ref);
      if (started !== null) startFingerprints.set(req.task.handle, started);
      const found = await tools();
      const source = await findSkill();
      const dir = path.join(snapshotsRoot(), `reviewer-${randomBytes(4).toString('hex')}`);
      let snap;
      try {
        snap = await snapshotReviewerSkill(source, dir);
      } catch (err) {
        await removeSnapshot(dir);
        throw err;
      }
      const lines = expandCommandLines(jobDefinition('reviews').hosts.mac?.commandLines ?? [], {
        skill_dir: snap.skillDir,
        mr_iid: String(mr.iid),
      });
      return {
        extras: {
          readRoots: [snap.dir],
          plugins: [{ dir: snap.dir, name: REVIEWER_PLUGIN_NAME, skills: [REVIEWER_SKILL] }],
          values: { skill_dir: snap.skillDir },
          ...(scope === 'comments'
            ? {
                model: req.job.settings.model === 'haiku' ? 'haiku' : COMMENTS_MODEL,
                budgetUsd: Math.min(COMMENTS_BUDGET_USD, req.job.settings.budget_usd),
              }
            : {}),
          promptValues: {
            ...(taskValues['review_scope'] === undefined ? { review_scope: 'full' } : {}),
            review_commands: (scope === 'comments' ? lines.filter((l) => l.includes(DIFF_SCRIPT)) : lines)
              .map((l) => `${COMMAND_INDENT}${l}`)
              .join('\n'),
          },
          pathDirs: found.pathDirs,
          env: { BASH_MAX_TIMEOUT_MS: BASH_TIMEOUT_MS },
        },
        dispose: () => removeSnapshot(snap.dir),
      };
    },

    async after(req, report) {
      if (report.outcome !== 'reported') return;
      const task = store.tasks.find(req.task.handle);
      if (task === undefined || task.status !== 'done-auto') return;
      const ref = task.ref;
      const verdict = parseVerdict(report.finishNotes ?? '');
      const values = promptValues(task);
      const head = values['head_sha'] ?? '';
      const url = values['mr_url'] ?? '';
      const commentsOnly = values['review_scope'] === 'comments';
      const live = req.job.settings.mode === 'live';
      const startFingerprint = startFingerprints.get(task.handle);
      startFingerprints.delete(task.handle);

      const raiseItem = (name: string, description: string): boolean => {
        if (store.tasks.openFor('reviews', ref) !== undefined) {
          log.info(`a newer review of ${ref} is open, so Friday raised no item for the finished one`);
          return false;
        }
        const item = store.tasks.create({
          job: 'reviews',
          ref,
          name,
          description,
          created_by: 'job',
          status: 'needs feedback',
        });
        store.handled.mark(
          'reviews',
          resultItemKey(ref),
          resultItemValue(item.handle, head, live ? 'live' : 'dry-run'),
        );
        return true;
      };

      const watch = async (state: WatchState): Promise<void> => {
        const fingerprint = startFingerprint ?? (await fingerprintOf(ref)) ?? '';
        store.handled.mark(
          'reviews',
          commentWatchKey(ref),
          commentWatchValue(state, head, fingerprint, live ? 'live' : 'dry-run'),
        );
      };

      if (verdict === 'superseded') return;
      if (verdict === null || (commentsOnly && verdict === 'changes')) {
        raiseItem(
          CHECK_NAME(ref),
          `The review finished without saying whether the merge request is ready for approval. Read its summary on the merge request. ${url}`,
        );
        return;
      }
      if (live && !commentsOnly) store.handled.mark('reviews', lastReviewedKey(ref), head);
      if (verdict === 'changes') {
        store.handled.clear('reviews', commentWatchKey(ref));
        return;
      }
      if (verdict === 'waiting') {
        const item = openResultItem(store, ref);
        if (item !== null) {
          store.tasks.cancel(
            item.task.handle,
            "Other reviewers' comments on the merge request are not addressed yet, so this approval item no longer holds.",
          );
        }
        await watch('waiting');
        return;
      }
      const dry = live
        ? ''
        : "Dry run: Friday posted nothing. The review it would have posted is in this task's actions.\n";
      const raised = raiseItem(
        APPROVAL_NAME(ref),
        `${dry}Friday reviewed "${mrTitle(task.name)}" at ${head.slice(0, 8)} and found nothing that blocks a merge, and every other reviewer's comment is addressed. Friday never approves: approve it yourself in GitLab if you agree. ${url}`,
      );
      if (raised) await watch('ready');
    },
  };
}
