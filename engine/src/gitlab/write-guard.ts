import { MergeRefusedError, WriteRefusedError } from './errors.js';

export type GitLabWriteEndpoint =
  | 'reply_to_thread'
  | 'resolve_thread'
  | 'award_emoji'
  | 'post_review_note'
  | 'post_mr_comment'
  | 'retry_job'
  | 'rebase_mr';

export interface AllowedWrite {
  endpoint: GitLabWriteEndpoint;
  method: 'POST' | 'PUT';
  path: RegExp;
}

export const ALLOWED_WRITES: readonly AllowedWrite[] = [
  {
    endpoint: 'reply_to_thread',
    method: 'POST',
    path: /^projects\/[^/]+\/merge_requests\/\d+\/discussions\/[0-9a-f]+\/notes$/,
  },
  {
    endpoint: 'resolve_thread',
    method: 'PUT',
    path: /^projects\/[^/]+\/merge_requests\/\d+\/discussions\/[0-9a-f]+$/,
  },
  {
    endpoint: 'award_emoji',
    method: 'POST',
    path: /^projects\/[^/]+\/merge_requests\/\d+\/notes\/\d+\/award_emoji$/,
  },
  { endpoint: 'post_review_note', method: 'POST', path: /^projects\/[^/]+\/merge_requests\/\d+\/discussions$/ },
  { endpoint: 'post_mr_comment', method: 'POST', path: /^projects\/[^/]+\/merge_requests\/\d+\/notes$/ },
  { endpoint: 'retry_job', method: 'POST', path: /^projects\/[^/]+\/jobs\/\d+\/retry$/ },
  { endpoint: 'rebase_mr', method: 'PUT', path: /^projects\/[^/]+\/merge_requests\/\d+\/rebase$/ },
];

const MERGE_KEYS = [
  'merge_when_pipeline_succeeds',
  'auto_merge',
  'auto_merge_strategy',
  'should_remove_source_branch',
  'state_event',
];

const MERGE_ROUTES = new Set([
  'merge',
  'merge_ref',
  'cancel_merge_when_pipeline_succeeds',
  'merge_when_pipeline_succeeds',
]);
const APPROVE_ROUTES = new Set(['approve', 'unapprove', 'approvals', 'approval_state', 'reset_approvals']);

function splitQuery(apiPath: string): { path: string; query: string } {
  const at = apiPath.indexOf('?');
  return at < 0 ? { path: apiPath, query: '' } : { path: apiPath.slice(0, at), query: apiPath.slice(at + 1) };
}

function collectKeys(value: unknown, into: Set<string>): void {
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, into);
    return;
  }
  for (const [k, v] of Object.entries(value)) {
    into.add(k);
    collectKeys(v, into);
  }
}

export function assertWriteAllowed(method: string, apiPath: string, body?: unknown): GitLabWriteEndpoint {
  const verb = method.toUpperCase();
  if (verb !== 'POST' && verb !== 'PUT') {
    throw new WriteRefusedError(`Refused ${method} ${apiPath}: only POST and PUT writes are allowed`);
  }
  const { path, query } = splitQuery(apiPath);
  const segments = path.split('/');
  const tail = segments[0] === 'projects' && segments[2] === 'merge_requests' ? (segments[4] ?? '') : '';
  if (MERGE_ROUTES.has(tail)) throw new MergeRefusedError(`Friday never merges: refused ${method} ${apiPath}`);
  if (APPROVE_ROUTES.has(tail)) throw new MergeRefusedError(`Friday never approves: refused ${method} ${apiPath}`);

  const keys = new Set<string>();
  collectKeys(body, keys);
  for (const pair of query.split('&')) keys.add(pair.split('=')[0] ?? '');
  for (const key of MERGE_KEYS) {
    if (keys.has(key)) {
      throw new MergeRefusedError(
        `Friday never merges, closes or sets auto-merge: refused "${key}" in ${method} ${apiPath}`,
      );
    }
  }

  const found = ALLOWED_WRITES.find((w) => w.method === verb && w.path.test(path));
  if (!found) throw new WriteRefusedError(`Refused ${method} ${path}: not an allowed GitLab write`);
  return found.endpoint;
}
