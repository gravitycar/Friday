import type { ActionResult, JobKey, JobMode, OutwardAction } from '../api/contract.js';
import type { GitLabClient, GitLabReader } from '../gitlab/client.js';
import type { Store, TaskRecord } from '../store/index.js';

export const OUTWARD_ACTIONS: readonly OutwardAction[] = [
  'reply_to_thread',
  'resolve_thread',
  'award_emoji',
  'post_review_note',
  'post_mr_comment',
  'retry_job',
  'rebase_mr',
  'push_branch',
  'force_push_branch',
];

export interface GateContext {
  task: string;
  runId: number | null;
  origin: 'agent' | 'outbox' | 'engine';
  runMode?: JobMode;
}

export interface BaseRequest {
  action: OutwardAction;
  ref: string;
}
export interface ReplyToThread extends BaseRequest {
  action: 'reply_to_thread';
  thread: string;
  body: string;
}
export interface ResolveThread extends BaseRequest {
  action: 'resolve_thread';
  thread: string;
}
export interface AwardEmoji extends BaseRequest {
  action: 'award_emoji';
  note: number;
  name: string;
  thread?: string;
}
export interface PostReviewNote extends BaseRequest {
  action: 'post_review_note';
  head_sha: string;
  file: string;
  new_line?: number;
  old_line?: number;
  old_path?: string;
  body: string;
}
export interface PostMrComment extends BaseRequest {
  action: 'post_mr_comment';
  body: string;
}
export interface RetryJob extends BaseRequest {
  action: 'retry_job';
  job: number;
}
export interface RebaseMr extends BaseRequest {
  action: 'rebase_mr';
}
export type GitLabActionRequest =
  ReplyToThread | ResolveThread | AwardEmoji | PostReviewNote | PostMrComment | RetryJob | RebaseMr;

export type OutcomeDetail = Record<string, string | number | boolean>;

export interface ActionOutcome {
  action: OutwardAction;
  result: ActionResult;
  target: string;
  reason: string | null;
  detail: OutcomeDetail | null;
}

export interface PreparedAction {
  target: string;
  scope: string | null;
  detail: string | null;
  perform(): Promise<OutcomeDetail | null>;
}

export interface HandlerEnv {
  task: TaskRecord;
  ctx: GateContext;
  reader: GitLabReader;
  client: GitLabClient;
  store: Store;
  mode: JobMode;
}

export interface ActionHandler<R extends BaseRequest = BaseRequest> {
  action: R['action'];
  parse(raw: Readonly<Record<string, unknown>>): R;
  target(req: R): string;
  prepare(req: R, env: HandlerEnv): Promise<PreparedAction>;
}

export type JobActionCheck = (req: BaseRequest, prepared: PreparedAction, env: HandlerEnv) => Promise<string | null>;
export type JobActionChecks = Partial<Record<JobKey, Partial<Record<OutwardAction, JobActionCheck>>>>;
