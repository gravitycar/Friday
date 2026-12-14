import { jobDefinition, JOB_KEYS } from '../jobs/registry.js';
import { GitLabNotFoundError, GitLabResponseError } from '../gitlab/errors.js';
import type { GitLabReader } from '../gitlab/client.js';
import { mrDetail, mrPipelines, projectPath } from '../gitlab/queries.js';
import type { Discussion, Job } from '../gitlab/types.js';
import { ActionRefusal } from './errors.js';
import { int, noExtraKeys, optInt, optStr, str, type RawRequest } from './fields.js';
import { MAX_POST_CHARS, withGeneratedNote } from './generated-note.js';
import { parseMrRef, targets, type MrRef } from './refs.js';
import type {
  ActionHandler,
  AwardEmoji,
  GitLabActionRequest,
  HandlerEnv,
  OutcomeDetail,
  PostMrComment,
  PostReviewNote,
  RebaseMr,
  ReplyToThread,
  ResolveThread,
  RetryJob,
} from './types.js';

export const THREAD_ID_RE = /^[0-9a-f]{1,64}$/;
export const EMOJI_NAME_RE = /^[a-z0-9_+-]{1,64}$/;
export const SHA_RE = /^[0-9a-f]{40}$/;

interface JobWithPipeline extends Job {
  pipeline: { id: number; sha: string; ref: string };
}

function mustRef(ref: string): MrRef {
  const parsed = parseMrRef(ref);
  if (!parsed) throw new ActionRefusal(`${ref} is not a merge request reference`);
  return parsed;
}

function refOf(raw: RawRequest): string {
  return str(raw, 'ref', { max: 300 });
}

function bodyOf(raw: RawRequest): string {
  return str(raw, 'body', { max: MAX_POST_CHARS });
}

function targetOr(ref: string, build: (r: MrRef) => string): string {
  const parsed = parseMrRef(ref);
  return parsed ? build(parsed) : ref;
}

const mrBase = (r: MrRef): string => `projects/${projectPath(r.project)}/merge_requests/${r.iid}`;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

async function discussion(reader: GitLabReader, r: MrRef, id: string): Promise<Discussion> {
  let found: unknown;
  try {
    found = await reader.get<unknown>(`${mrBase(r)}/discussions/${id}`);
  } catch (err) {
    if (err instanceof GitLabNotFoundError) throw new ActionRefusal('thread not found on this MR');
    throw err;
  }
  if (!isObject(found) || typeof found['id'] !== 'string' || !Array.isArray(found['notes'])) {
    throw new GitLabResponseError(`GitLab returned a discussion for ${id} without id and notes`);
  }
  return found as unknown as Discussion;
}

async function jobDetail(reader: GitLabReader, project: string, id: number): Promise<JobWithPipeline> {
  const found = await reader.get<unknown>(`projects/${projectPath(project)}/jobs/${id}`);
  if (!isObject(found) || typeof found['name'] !== 'string' || typeof found['status'] !== 'string') {
    throw new GitLabResponseError(`GitLab returned job ${id} without a name and status`);
  }
  const pipeline = found['pipeline'];
  if (
    !isObject(pipeline) ||
    typeof pipeline['id'] !== 'number' ||
    typeof pipeline['sha'] !== 'string' ||
    typeof pipeline['ref'] !== 'string'
  ) {
    throw new GitLabResponseError(`GitLab returned job ${id} without a pipeline id, sha and ref`);
  }
  return found as unknown as JobWithPipeline;
}

function fridayResponded(env: HandlerEnv, ref: MrRef, thread: string): boolean {
  const results = env.mode === 'live' ? (['done'] as const) : (['done', 'would'] as const);
  const replyTarget = targets.thread(ref, thread);
  for (const job of JOB_KEYS) {
    const actions = jobDefinition(job).outwardActions;
    for (const result of results) {
      if (
        actions.includes('reply_to_thread') &&
        env.store.actions.count({
          job,
          action: 'reply_to_thread',
          result,
          ref: env.task.ref,
          target: replyTarget,
        }) > 0
      ) {
        return true;
      }
      if (
        actions.includes('award_emoji') &&
        env.store.actions.count({
          job,
          action: 'award_emoji',
          result,
          ref: env.task.ref,
          scope: `thread:${thread}`,
        }) > 0
      ) {
        return true;
      }
    }
  }
  return false;
}

function noteIds(d: Discussion): number[] {
  return d.notes.map((n) => n.id);
}

const replyToThread: ActionHandler<ReplyToThread> = {
  action: 'reply_to_thread',
  parse(raw) {
    noExtraKeys(raw, ['action', 'ref', 'thread', 'body']);
    return {
      action: 'reply_to_thread',
      ref: refOf(raw),
      thread: str(raw, 'thread', { max: 64, pattern: THREAD_ID_RE }),
      body: bodyOf(raw),
    };
  },
  target: (req) => targetOr(req.ref, (r) => targets.thread(r, req.thread)),
  async prepare(req, env) {
    const r = mustRef(req.ref);
    const found = await discussion(env.reader, r, req.thread);
    if (found.individual_note) throw new ActionRefusal('thread is a single comment and cannot be replied to');
    const body = withGeneratedNote(req.body);
    return {
      target: targets.thread(r, req.thread),
      scope: null,
      detail: body,
      async perform() {
        const note = await env.client.write<{ id?: unknown } | null>(
          'POST',
          `${mrBase(r)}/discussions/${req.thread}/notes`,
          { body },
        );
        return typeof note?.id === 'number' ? { note_id: note.id } : null;
      },
    };
  },
};

const resolveThread: ActionHandler<ResolveThread> = {
  action: 'resolve_thread',
  parse(raw) {
    noExtraKeys(raw, ['action', 'ref', 'thread']);
    return {
      action: 'resolve_thread',
      ref: refOf(raw),
      thread: str(raw, 'thread', { max: 64, pattern: THREAD_ID_RE }),
    };
  },
  target: (req) => targetOr(req.ref, (r) => targets.thread(r, req.thread)),
  async prepare(req, env) {
    const r = mustRef(req.ref);
    const found = await discussion(env.reader, r, req.thread);
    if (!found.notes.some((n) => n.resolvable)) throw new ActionRefusal('thread has nothing to resolve');
    if (!fridayResponded(env, r, req.thread)) {
      throw new ActionRefusal('Friday has not replied to or reacted on this thread');
    }
    return {
      target: targets.thread(r, req.thread),
      scope: null,
      detail: null,
      async perform() {
        await env.client.write('PUT', `${mrBase(r)}/discussions/${req.thread}`, { resolved: true });
        return null;
      },
    };
  },
};

const awardEmoji: ActionHandler<AwardEmoji> = {
  action: 'award_emoji',
  parse(raw) {
    noExtraKeys(raw, ['action', 'ref', 'note', 'name', 'thread']);
    const thread = optStr(raw, 'thread', { max: 64, pattern: THREAD_ID_RE });
    const req: AwardEmoji = {
      action: 'award_emoji',
      ref: refOf(raw),
      note: int(raw, 'note', { min: 1 }),
      name: str(raw, 'name', { max: 64, pattern: EMOJI_NAME_RE }),
    };
    if (thread !== undefined) req.thread = thread;
    return req;
  },
  target: (req) => targetOr(req.ref, (r) => targets.note(r, req.note)),
  async prepare(req, env) {
    const r = mustRef(req.ref);
    if (req.thread !== undefined) {
      const found = await discussion(env.reader, r, req.thread);
      if (!noteIds(found).includes(req.note)) throw new ActionRefusal('note is not part of that thread');
    } else {
      try {
        await env.reader.get<unknown>(`${mrBase(r)}/notes/${req.note}`);
      } catch (err) {
        if (err instanceof GitLabNotFoundError) throw new ActionRefusal('note not found on this MR');
        throw err;
      }
    }
    return {
      target: targets.note(r, req.note),
      scope: req.thread === undefined ? null : `thread:${req.thread}`,
      detail: `:${req.name}:`,
      async perform() {
        await env.client.write('POST', `${mrBase(r)}/notes/${req.note}/award_emoji`, { name: req.name });
        return null;
      },
    };
  },
};

function checkFilePath(file: string): void {
  if (file.length > 500 || file.includes('\0') || file.startsWith('/') || file.split('/').includes('..')) {
    throw new ActionRefusal('file must be a relative path inside the repository');
  }
}

function reviewTarget(r: MrRef, req: PostReviewNote): string {
  return req.new_line !== undefined
    ? targets.line(r, req.file, 'new', req.new_line)
    : targets.line(r, req.file, 'old', req.old_line ?? 0);
}

const postReviewNote: ActionHandler<PostReviewNote> = {
  action: 'post_review_note',
  parse(raw) {
    noExtraKeys(raw, ['action', 'ref', 'head_sha', 'file', 'new_line', 'old_line', 'old_path', 'body']);
    const file = str(raw, 'file', { max: 500 });
    checkFilePath(file);
    const newLine = optInt(raw, 'new_line', { min: 1 });
    const oldLine = optInt(raw, 'old_line', { min: 1 });
    if (newLine === undefined && oldLine === undefined) throw new ActionRefusal('new_line or old_line is required');
    const oldPath = optStr(raw, 'old_path', { max: 500 });
    if (oldPath !== undefined) checkFilePath(oldPath);
    const req: PostReviewNote = {
      action: 'post_review_note',
      ref: refOf(raw),
      head_sha: str(raw, 'head_sha', { max: 40, pattern: SHA_RE }),
      file,
      body: bodyOf(raw),
    };
    if (newLine !== undefined) req.new_line = newLine;
    if (oldLine !== undefined) req.old_line = oldLine;
    if (oldPath !== undefined) req.old_path = oldPath;
    return req;
  },
  target: (req) => targetOr(req.ref, (r) => reviewTarget(r, req)),
  async prepare(req, env) {
    const r = mustRef(req.ref);
    const detail = await mrDetail(env.reader, r.project, r.iid);
    const refs = detail.diff_refs;
    if (!refs) throw new ActionRefusal('the MR has no diff yet');
    if (refs.head_sha !== req.head_sha) {
      throw new ActionRefusal(`the MR head moved to ${refs.head_sha.slice(0, 8)}; review the new head`);
    }
    const body = withGeneratedNote(req.body);
    const position: Record<string, unknown> = {
      position_type: 'text',
      base_sha: refs.base_sha,
      start_sha: refs.start_sha,
      head_sha: refs.head_sha,
      new_path: req.file,
      old_path: req.old_path ?? req.file,
    };
    if (req.new_line !== undefined) position['new_line'] = req.new_line;
    if (req.old_line !== undefined) position['old_line'] = req.old_line;
    return {
      target: reviewTarget(r, req),
      scope: null,
      detail: body,
      async perform() {
        const created = await env.client.write<{ id?: unknown } | null>('POST', `${mrBase(r)}/discussions`, {
          body,
          position,
        });
        return typeof created?.id === 'string' ? { discussion_id: created.id } : null;
      },
    };
  },
};

const postMrComment: ActionHandler<PostMrComment> = {
  action: 'post_mr_comment',
  parse(raw) {
    noExtraKeys(raw, ['action', 'ref', 'body']);
    return { action: 'post_mr_comment', ref: refOf(raw), body: bodyOf(raw) };
  },
  target: (req) => targetOr(req.ref, targets.mr),
  async prepare(req, env) {
    const r = mustRef(req.ref);
    await mrDetail(env.reader, r.project, r.iid);
    const body = withGeneratedNote(req.body);
    return {
      target: targets.mr(r),
      scope: null,
      detail: body,
      async perform() {
        const note = await env.client.write<{ id?: unknown } | null>('POST', `${mrBase(r)}/notes`, { body });
        return typeof note?.id === 'number' ? { note_id: note.id } : null;
      },
    };
  },
};

const retryJob: ActionHandler<RetryJob> = {
  action: 'retry_job',
  parse(raw) {
    noExtraKeys(raw, ['action', 'ref', 'job']);
    return { action: 'retry_job', ref: refOf(raw), job: int(raw, 'job', { min: 1 }) };
  },
  target: (req) => targetOr(req.ref, (r) => `${targets.mr(r)} job ${req.job}`),
  async prepare(req, env) {
    const r = mustRef(req.ref);
    const found = await jobDetail(env.reader, r.project, req.job);
    const pipelines = await mrPipelines(env.reader, r.project, r.iid);
    if (!pipelines.some((p) => p.id === found.pipeline.id)) {
      throw new ActionRefusal('job is not in a pipeline of this MR');
    }
    if (found.status !== 'failed' && found.status !== 'canceled') {
      throw new ActionRefusal(`job is ${found.status}, only a failed or canceled job can be retried`);
    }
    return {
      target: targets.ciJob(r, found.name, req.job),
      scope: `${found.pipeline.sha}:${found.name}`,
      detail: null,
      async perform() {
        const created = await env.client.write<{ id?: unknown } | null>(
          'POST',
          `projects/${projectPath(r.project)}/jobs/${req.job}/retry`,
        );
        const out: OutcomeDetail | null = typeof created?.id === 'number' ? { job_id: created.id } : null;
        return out;
      },
    };
  },
};

const rebaseMr: ActionHandler<RebaseMr> = {
  action: 'rebase_mr',
  parse(raw) {
    noExtraKeys(raw, ['action', 'ref']);
    return { action: 'rebase_mr', ref: refOf(raw) };
  },
  target: (req) => targetOr(req.ref, targets.mr),
  async prepare(req, env) {
    const r = mustRef(req.ref);
    const detail = await mrDetail(env.reader, r.project, r.iid, { includeRebaseInProgress: true });
    if (detail.state !== 'opened') throw new ActionRefusal(`the MR is ${detail.state}, not open`);
    if (detail.rebase_in_progress === true) throw new ActionRefusal('a rebase is already running on this MR');
    return {
      target: targets.mr(r),
      scope: null,
      detail: null,
      async perform() {
        await env.client.write('PUT', `${mrBase(r)}/rebase`);
        return null;
      },
    };
  },
};

export const GITLAB_HANDLERS: Readonly<Record<GitLabActionRequest['action'], ActionHandler>> = {
  reply_to_thread: replyToThread,
  resolve_thread: resolveThread,
  award_emoji: awardEmoji,
  post_review_note: postReviewNote,
  post_mr_comment: postMrComment,
  retry_job: retryJob,
  rebase_mr: rebaseMr,
};
