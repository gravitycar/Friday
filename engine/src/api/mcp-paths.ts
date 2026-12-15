const ID = /^\d+$/;
const ANY = /^[^/]+$/;

type Rest = readonly string[];

const MR_SUB = new Set([
  'discussions',
  'notes',
  'changes',
  'diffs',
  'raw_diffs',
  'commits',
  'pipelines',
  'award_emoji',
  'versions',
  'participants',
]);
const PIPELINE_SUB = new Set(['jobs', 'bridges', 'test_report', 'test_report_summary']);
const COMMIT_SUB = new Set(['diff', 'statuses', 'comments', 'merge_requests', 'refs']);
const REPOSITORY_SUB = new Set(['files', 'tree', 'compare', 'commits', 'branches', 'merge_base']);

export const DENIED_PATH_WORDS: readonly string[] = [
  'variables',
  'access_tokens',
  'deploy_tokens',
  'deploy_keys',
  'hooks',
  'runners',
  'impersonation_tokens',
  'secure_files',
  'users',
  'admin',
];

function isAllowedRest(rest: Rest): boolean {
  const [head, second, third, ...more] = rest;
  if (head === undefined) return true;
  switch (head) {
    case 'merge_requests':
      if (second === undefined) return true;
      if (!ID.test(second)) return false;
      if (third === undefined) return true;
      return MR_SUB.has(third);
    case 'pipelines':
      if (second === undefined) return true;
      if (!ID.test(second)) return false;
      if (third === undefined) return true;
      return PIPELINE_SUB.has(third) && more.length === 0;
    case 'jobs':
      if (second === undefined || !ID.test(second)) return false;
      return third === undefined || (third === 'trace' && more.length === 0);
    case 'commits':
      if (second === undefined) return true;
      if (!ANY.test(second)) return false;
      if (third === undefined) return true;
      return COMMIT_SUB.has(third) && more.length === 0;
    case 'repository':
      return second !== undefined && REPOSITORY_SUB.has(second);
    default:
      return false;
  }
}

export function checkGitLabReadPath(input: string): string | null {
  const refusal = `gitlab_read cannot read ${input.split('?')[0]?.slice(0, 120) ?? ''}. It reads a project, its merge requests, pipelines, jobs, commits and repository files.`;
  const path = (input.split('?')[0] ?? '').toLowerCase();
  const segments = path.split('/');
  if (segments[0] !== 'projects' || segments.length < 2 || segments[1] === '') return refusal;
  const rest = segments.slice(2);
  if (rest[0] !== 'repository' || rest[1] !== 'files') {
    for (const segment of segments) {
      const decoded = safeDecode(segment);
      if (DENIED_PATH_WORDS.includes(decoded)) return refusal;
    }
  }
  return isAllowedRest(rest) ? null : refusal;
}

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function stripTokenFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripTokenFields);
  if (typeof value !== 'object' || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (key.toLowerCase().endsWith('_token')) continue;
    out[key] = stripTokenFields(item);
  }
  return out;
}

export function isTextEndpoint(input: string): boolean {
  const segments = (input.split('?')[0] ?? '').toLowerCase().split('/');
  if (segments[0] !== 'projects') return false;
  const rest = segments.slice(2);
  if (rest.length === 3 && rest[0] === 'jobs' && ID.test(rest[1] ?? '') && rest[2] === 'trace') return true;
  return (
    rest.length === 4 && rest[0] === 'repository' && rest[1] === 'files' && (rest[2] ?? '') !== '' && rest[3] === 'raw'
  );
}

export function hasFormatKey(
  query: Record<string, unknown> | undefined,
  pathQuery: readonly [string, string][],
): boolean {
  const keys = [...Object.keys(query ?? {}), ...pathQuery.map(([k]) => k)];
  return keys.some((k) => k.toLowerCase() === 'format');
}

export function stripTokenFieldsFromText(text: string): string {
  const head = text.trimStart()[0];
  if (head !== '{' && head !== '[') return text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text;
  }
  return typeof parsed === 'object' && parsed !== null ? JSON.stringify(stripTokenFields(parsed)) : text;
}
