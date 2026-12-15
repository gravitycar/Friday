import { ActionRefusal } from '../actions/errors.js';
import { noExtraKeys, str, type RawRequest } from '../actions/fields.js';
import { SHA_RE } from '../actions/gitlab-actions.js';
import { parseMrRef } from '../actions/refs.js';
import type { ActionHandler, BaseRequest, HandlerEnv, OutcomeDetail, PreparedAction } from '../actions/types.js';
import { CommandFailedError } from '../exec.js';
import { GitLabError } from '../gitlab/errors.js';
import { mrDetail } from '../gitlab/queries.js';
import type { Logger } from '../log.js';
import { redactString } from '../log.js';
import { TaskPromptValuesError } from '../runs/errors.js';
import { promptValues } from '../runs/prompt.js';
import { repoFor, type EngineSettingsFile } from '../settings/engine-settings.js';
import { InvalidRefError } from '../workspace/errors.js';
import type { CloneHandle, CloneManager } from '../workspace/clones.js';
import { RESUME_RETENTION_DAYS, type TaskLookup } from '../workspace/work-folders.js';
import { BundleFormatError, readBundleHeader } from './bundle.js';
import type { StagedBundles } from './staged-bundles.js';

export interface PushBranch extends BaseRequest {
  action: 'push_branch';
  branch: string;
  commit: string;
}

export interface ForcePushBranch extends BaseRequest {
  action: 'force_push_branch';
  branch: string;
  commit: string;
}

export const PROTECTED_BRANCHES: ReadonlySet<string> = new Set(['master', 'main', 'develop']);
export const MAX_PUSH_COMMITS = 100;
const MAX_SUMMARY_CHARS = 20_000;
export const BUNDLE_REF_PREFIX = 'refs/friday/bundles/';

const BRANCH_RE = /^[A-Za-z0-9._/-]+$/;
const DAY_MS = 24 * 60 * 60 * 1000;

export class PushRejectedError extends GitLabError {}

export function bundleRef(handle: string): string {
  return `${BUNDLE_REF_PREFIX}${handle}`;
}

function short(sha: string): string {
  return sha.slice(0, 8);
}

function branchOf(raw: RawRequest): string {
  const branch = str(raw, 'branch', { max: 255, pattern: BRANCH_RE });
  if (
    branch.startsWith('-') ||
    branch.startsWith('/') ||
    branch.endsWith('/') ||
    branch.endsWith('.lock') ||
    branch.includes('..') ||
    branch.includes('//') ||
    branch.includes('@{')
  ) {
    throw new ActionRefusal('branch is not in the expected format');
  }
  return branch;
}

function firstLine(text: string): string {
  const line = text.split('\n').find((l) => l.trim() !== '') ?? 'no details';
  return redactString(line.trim()).slice(0, 300);
}

function failedWith(err: unknown, code: number): boolean {
  return err instanceof CommandFailedError && err.result.code === code && !err.result.timedOut && !err.result.aborted;
}

function stderrOf(err: unknown): string {
  return err instanceof CommandFailedError ? err.result.stderr || err.result.stdout : String(err);
}

export interface PushHandlerDeps {
  clones: CloneManager;
  bundles: StagedBundles;
  settings: () => EngineSettingsFile;
  log: Logger;
}

function createPushHandler<R extends PushBranch | ForcePushBranch>(
  action: R['action'],
  deps: PushHandlerDeps,
): ActionHandler<R> {
  const force = action === 'force_push_branch';
  const { clones, bundles, log } = deps;

  const prepare = async (req: R, env: HandlerEnv): Promise<PreparedAction> => {
    if (env.ctx.origin !== 'outbox') throw new ActionRefusal('pushes come only from a Bartleby handback');
    const file = env.ctx.runId === null ? null : bundles.get(env.ctx.task, env.ctx.runId);
    if (file === null) throw new ActionRefusal('the run handed back no bundle');

    const mr = parseMrRef(req.ref);
    if (!mr) throw new ActionRefusal(`${req.ref} is not a merge request reference`);
    const detail = await mrDetail(env.reader, mr.project, mr.iid);
    if (detail.state !== 'opened') throw new ActionRefusal('the MR is not open');
    const sourceProject = (detail as unknown as { source_project_id?: number }).source_project_id;
    if (sourceProject !== detail.project_id) {
      throw new ActionRefusal("pushes to a fork's branch are not supported");
    }
    if (detail.source_branch !== req.branch) {
      throw new ActionRefusal(`${req.branch} is not this MR's source branch ${detail.source_branch}`);
    }
    const defaultBranch = repoFor(deps.settings(), mr.project).default_branch;
    if (req.branch === defaultBranch || req.branch === detail.target_branch || PROTECTED_BRANCHES.has(req.branch)) {
      throw new ActionRefusal(`Friday never pushes to ${req.branch}`);
    }

    let header;
    try {
      header = await readBundleHeader(file);
    } catch (err) {
      if (err instanceof BundleFormatError) {
        throw new ActionRefusal(`the bundle is not a valid git bundle: ${err.message}`);
      }
      throw err;
    }
    const only = header.refs.length === 1 ? header.refs[0] : undefined;
    if (only === undefined || only.name !== `refs/heads/${req.branch}` || only.sha !== req.commit) {
      throw new ActionRefusal(`the bundle must hold only refs/heads/${req.branch} at ${req.commit}`);
    }

    let lastSeen = '';
    if (force) {
      try {
        lastSeen = promptValues(env.task)['last_seen_sha'] ?? '';
      } catch (err) {
        if (!(err instanceof TaskPromptValuesError)) throw err;
      }
      if (!SHA_RE.test(lastSeen)) throw new ActionRefusal('the task has no last-seen commit');
      if (detail.sha !== lastSeen) {
        throw new ActionRefusal(`the branch moved since Friday last saw it at ${short(lastSeen)}`);
      }
    }

    const handle = env.ctx.task;
    const branchRef = `refs/remotes/origin/${req.branch}`;
    const targetRef = `refs/remotes/origin/${detail.target_branch}`;

    const checked = await clones
      .withClone(mr.project, async (c) => {
        try {
          await c.fetch([`+refs/heads/${req.branch}:${branchRef}`, `+refs/heads/${detail.target_branch}:${targetRef}`]);
        } catch (err) {
          if (err instanceof InvalidRefError) throw new ActionRefusal(`${err.message}`);
          throw err;
        }
        const old = await c.revParse(branchRef);
        if (old === null || old !== detail.sha) {
          throw new ActionRefusal('the branch moved during the check; Friday will not push over it');
        }
        try {
          await c.git(
            ['fetch', '--no-tags', '--no-write-fetch-head', file, `+refs/heads/${req.branch}:${bundleRef(handle)}`],
            { config: { 'protocol.file.allow': 'always' } },
          );
        } catch (err) {
          throw new ActionRefusal(`the bundle could not be read: ${firstLine(stderrOf(err))}`);
        }
        try {
          if ((await c.revParse(bundleRef(handle))) !== req.commit) {
            throw new ActionRefusal('the bundle tip is not the commit the request names');
          }
          if (req.commit === old) throw new ActionRefusal('the bundle adds no commits');

          let base = old;
          if (force) {
            try {
              base = (await c.git(['merge-base', req.commit, targetRef])).trim();
            } catch (err) {
              if (failedWith(err, 1)) {
                throw new ActionRefusal(`the bundle shares no history with ${detail.target_branch}`);
              }
              throw err;
            }
          } else {
            try {
              await c.git(['merge-base', '--is-ancestor', old, req.commit]);
            } catch (err) {
              if (failedWith(err, 1)) {
                throw new ActionRefusal('push_branch only adds commits; this would rewrite the branch');
              }
              throw err;
            }
          }
          const count = Number((await c.git(['rev-list', '--count', `${base}..${req.commit}`])).trim());
          if (!Number.isInteger(count) || count < 1 || count > MAX_PUSH_COMMITS) {
            throw new ActionRefusal(`the bundle adds ${count} commits; Friday pushes 1 to ${MAX_PUSH_COMMITS}`);
          }
          const summary = (
            await c.git(['log', '--no-decorate', '--format=%h %<(120,trunc)%s', '-n', '20', `${base}..${req.commit}`])
          )
            .trim()
            .slice(0, MAX_SUMMARY_CHARS);
          return { old, count, summary };
        } catch (err) {
          await c.git(['update-ref', '-d', bundleRef(handle)]).catch(() => undefined);
          throw err;
        }
      })
      .catch((err: unknown) => {
        if (err instanceof ActionRefusal) {
          log.warn('push refused during the check', { task: handle, reason: err.reason });
        }
        throw err;
      });

    const performPush = async (c: CloneHandle): Promise<void> => {
      const args = ['push', '--porcelain', '--no-verify'];
      if (force) args.push(`--force-with-lease=refs/heads/${req.branch}:${lastSeen}`);
      args.push('origin', `${req.commit}:refs/heads/${req.branch}`);
      try {
        await c.git(args, { auth: true });
      } catch (err) {
        await c.git(['update-ref', '-d', bundleRef(handle)]).catch(() => undefined);
        if (err instanceof CommandFailedError) {
          throw new PushRejectedError(`push rejected: ${firstLine(stderrOf(err))}`);
        }
        throw err;
      }
      await c.git(['update-ref', '-d', bundleRef(handle)]).catch(() => undefined);
    };

    return {
      target: `${req.ref} branch ${req.branch}`,
      scope: `branch:${req.branch}`,
      detail: `${checked.count} commit(s) ${short(checked.old)} → ${short(req.commit)}\n${checked.summary}`,
      perform: async (): Promise<OutcomeDetail | null> => {
        await clones.withClone(mr.project, performPush);
        return { pushed: req.commit, commits: checked.count };
      },
    };
  };

  return {
    action,
    parse: (raw) => {
      noExtraKeys(raw, ['action', 'ref', 'branch', 'commit']);
      return {
        action,
        ref: str(raw, 'ref', { max: 300 }),
        branch: branchOf(raw),
        commit: str(raw, 'commit', { max: 40, pattern: SHA_RE }),
      } as R;
    },
    target: (req) => `${req.ref} branch ${req.branch}`.slice(0, 300),
    prepare,
  };
}

export function createPushHandlers(deps: PushHandlerDeps): {
  push_branch: ActionHandler<PushBranch>;
  force_push_branch: ActionHandler<ForcePushBranch>;
} {
  return {
    push_branch: createPushHandler<PushBranch>('push_branch', deps),
    force_push_branch: createPushHandler<ForcePushBranch>('force_push_branch', deps),
  };
}

export async function pruneBundleRefs(clones: CloneManager, lookup: TaskLookup, now: Date): Promise<string[]> {
  const deleted: string[] = [];
  const retentionMs = RESUME_RETENTION_DAYS * DAY_MS;
  for (const project of clones.projects()) {
    await clones.withClone(project, async (c) => {
      const listing = await c.git(['for-each-ref', '--format=%(refname)', BUNDLE_REF_PREFIX]);
      for (const name of listing.split('\n').filter((l) => l.startsWith(BUNDLE_REF_PREFIX))) {
        const task = lookup(name.slice(BUNDLE_REF_PREFIX.length));
        const stale =
          task === undefined || (task.closedAt !== null && now.getTime() - Date.parse(task.closedAt) > retentionMs);
        if (!stale) continue;
        await c.git(['update-ref', '-d', name]);
        deleted.push(name);
      }
    });
  }
  return deleted;
}
