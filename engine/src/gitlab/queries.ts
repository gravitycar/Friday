import type { GitLabReader } from './client.js';
import { GitLabResponseError } from './errors.js';
import type { AwardEmoji, Discussion, GitLabUser, Job, MR, MRDetail, Pipeline, TokenInfo } from './types.js';

export const projectPath = (project: string): string => encodeURIComponent(project);

const mrPath = (project: string, iid: number): string => `projects/${projectPath(project)}/merge_requests/${iid}`;

export function currentUser(gl: GitLabReader): Promise<GitLabUser> {
  return gl.get<GitLabUser>('user');
}

export function tokenInfo(gl: GitLabReader): Promise<TokenInfo> {
  return gl.get<TokenInfo>('personal_access_tokens/self');
}

function assertMrShape(value: unknown): MR {
  const mr = value as Record<string, unknown> | null;
  const need = (field: string, ok: boolean): void => {
    if (!ok) throw new GitLabResponseError(`GitLab returned an MR without a valid "${field}"`);
  };
  need('mr', mr !== null && typeof mr === 'object');
  const m = mr as Record<string, unknown>;
  need('iid', typeof m['iid'] === 'number');
  need('sha', typeof m['sha'] === 'string');
  need('source_branch', typeof m['source_branch'] === 'string');
  need('target_branch', typeof m['target_branch'] === 'string');
  const author = m['author'] as Record<string, unknown> | null | undefined;
  need('author.id', author !== null && typeof author === 'object' && typeof author['id'] === 'number');
  return value as MR;
}

async function openMrs(gl: GitLabReader, project: string, filter: Record<string, number>): Promise<MR[]> {
  const list = await gl.getAll<unknown>(`projects/${projectPath(project)}/merge_requests`, {
    state: 'opened',
    order_by: 'updated_at',
    ...filter,
  });
  return list.map(assertMrShape);
}

export function openMrsByAuthor(gl: GitLabReader, project: string, authorId: number): Promise<MR[]> {
  return openMrs(gl, project, { author_id: authorId });
}

export function openMrsAsReviewer(gl: GitLabReader, project: string, reviewerId: number): Promise<MR[]> {
  return openMrs(gl, project, { reviewer_id: reviewerId });
}

export async function mrDetail(
  gl: GitLabReader,
  project: string,
  iid: number,
  opts: { includeRebaseInProgress?: boolean } = {},
): Promise<MRDetail> {
  const detail = await gl.get<unknown>(
    mrPath(project, iid),
    opts.includeRebaseInProgress ? { include_rebase_in_progress: true } : undefined,
  );
  return assertMrShape(detail) as MRDetail;
}

export function mrPipelines(gl: GitLabReader, project: string, iid: number): Promise<Pipeline[]> {
  return gl.getAll<Pipeline>(`${mrPath(project, iid)}/pipelines`);
}

export function pipelineJobs(gl: GitLabReader, project: string, pipelineId: number): Promise<Job[]> {
  return gl.getAll<Job>(`projects/${projectPath(project)}/pipelines/${pipelineId}/jobs`, { include_retried: true });
}

export function newestByName(jobs: readonly Job[]): Map<string, Job> {
  const newest = new Map<string, Job>();
  for (const job of jobs) {
    const current = newest.get(job.name);
    if (!current || job.id > current.id) newest.set(job.name, job);
  }
  return newest;
}

export function jobLog(gl: GitLabReader, project: string, jobId: number): Promise<string> {
  return gl.getText(`projects/${projectPath(project)}/jobs/${jobId}/trace`);
}

export function logTail(log: string, maxChars = 200_000): string {
  if (log.length <= maxChars) return log;
  const tail = log.slice(log.length - maxChars);
  const lineStart = tail.indexOf('\n');
  return lineStart < 0 ? tail : tail.slice(lineStart + 1);
}

export function discussions(gl: GitLabReader, project: string, iid: number): Promise<Discussion[]> {
  return gl.getAll<Discussion>(`${mrPath(project, iid)}/discussions`);
}

export function noteAwards(gl: GitLabReader, project: string, iid: number, noteId: number): Promise<AwardEmoji[]> {
  return gl.getAll<AwardEmoji>(`${mrPath(project, iid)}/notes/${noteId}/award_emoji`);
}

export function hasConflict(mr: Pick<MR, 'has_conflicts' | 'detailed_merge_status'>): boolean {
  return mr.has_conflicts || mr.detailed_merge_status === 'conflict';
}

const UNSETTLED_DETAILED = new Set(['checking', 'unchecked', 'preparing', 'approvals_syncing']);
const UNSETTLED_LEGACY = new Set(['checking', 'unchecked', 'cannot_be_merged_recheck']);

export function mergeStatusSettled(mr: Pick<MR, 'detailed_merge_status' | 'merge_status'>): boolean {
  if (UNSETTLED_DETAILED.has(mr.detailed_merge_status)) return false;
  return mr.merge_status === undefined || !UNSETTLED_LEGACY.has(mr.merge_status);
}
