import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { parseMrRef } from '../../actions/refs.js';
import type { Logger } from '../../log.js';
import { snapshotsRoot } from '../../paths.js';
import { expandCommandLines } from '../../permissions/command-lines.js';
import type { JobRunHook } from '../../queue/job-hooks.js';
import { promptValues } from '../../runs/prompt.js';
import { removeSnapshot } from '../../runs/job-snapshot.js';
import type { Store } from '../../store/index.js';
import { jobDefinition } from '../registry.js';
import { APPROVAL_NAME, CHECK_NAME, lastReviewedKey, resultItemKey, resultItemValue } from './markers.js';
import {
  REVIEWER_PLUGIN_NAME,
  REVIEWER_SKILL,
  ReviewerSkillError,
  findReviewerSkill,
  snapshotReviewerSkill,
  type ReviewerSkillSource,
} from './reviewer-skill.js';
import { resolveReviewerTools, type ReviewerTools } from './tools.js';

export type Verdict = 'ready' | 'changes' | 'superseded';

const VERDICT_RE = /^Verdict: (ready for approval|changes needed|superseded)$/;
const VERDICTS: Readonly<Record<string, Verdict>> = {
  'ready for approval': 'ready',
  'changes needed': 'changes',
  superseded: 'superseded',
};
const BASH_TIMEOUT_MS = '1200000';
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
}

export function reviewsRunHook(deps: ReviewsHookDeps): JobRunHook {
  const { store, log } = deps;
  const findSkill = deps.findSkill ?? ((): Promise<ReviewerSkillSource> => findReviewerSkill());
  const tools = deps.tools ?? ((): Promise<ReviewerTools> => resolveReviewerTools());

  return {
    async prepare(req) {
      const mr = parseMrRef(req.task.ref);
      if (mr === null) throw new ReviewerSkillError('A review task needs a merge request ref.');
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
          promptValues: { review_commands: lines.map((l) => `${COMMAND_INDENT}${l}`).join('\n') },
          pathDirs: found.pathDirs,
          env: { BASH_MAX_TIMEOUT_MS: BASH_TIMEOUT_MS },
        },
        dispose: () => removeSnapshot(snap.dir),
      };
    },

    after(req, report) {
      if (report.outcome !== 'reported') return Promise.resolve();
      const task = store.tasks.find(req.task.handle);
      if (task === undefined || task.status !== 'done-auto') return Promise.resolve();
      const ref = task.ref;
      const verdict = parseVerdict(report.finishNotes ?? '');
      const values = promptValues(task);
      const head = values['head_sha'] ?? '';
      const url = values['mr_url'] ?? '';
      const live = req.job.settings.mode === 'live';

      const raiseItem = (name: string, description: string): void => {
        if (store.tasks.openFor('reviews', ref) !== undefined) {
          log.info(`a newer review of ${ref} is open, so Friday raised no item for the finished one`);
          return;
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
      };

      if (verdict === 'superseded') return Promise.resolve();
      if (verdict === null) {
        raiseItem(
          CHECK_NAME(ref),
          `The review finished without saying whether the merge request is ready for approval. Read its summary on the merge request. ${url}`,
        );
        return Promise.resolve();
      }
      if (live) store.handled.mark('reviews', lastReviewedKey(ref), head);
      if (verdict === 'ready') {
        const dry = live
          ? ''
          : "Dry run: Friday posted nothing. The review it would have posted is in this task's actions.\n";
        raiseItem(
          APPROVAL_NAME(ref),
          `${dry}Friday reviewed "${mrTitle(task.name)}" at ${head.slice(0, 8)} and found nothing that blocks a merge. Friday never approves: approve it yourself in GitLab if you agree. ${url}`,
        );
      }
      return Promise.resolve();
    },
  };
}
