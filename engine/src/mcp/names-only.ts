export class NamesOnlyViolation extends Error {
  constructor(readonly path: string) {
    super(`An MCP result carried an internal task id at ${path}`);
  }
}

export const TASK_HANDLE_RE = /tk_[a-z2-7]{16}/;

const GITLAB_OWNED_KEYS: ReadonlySet<string> = new Set(['data', 'detail']);

function idKey(key: string): boolean {
  return key === 'id' || key === 'handle' || key.endsWith('_id') || key.endsWith('_handle');
}

function visit(value: unknown, at: string, checkKeys: boolean, gitlabTop: boolean): void {
  if (typeof value === 'string') {
    if (TASK_HANDLE_RE.test(value)) throw new NamesOnlyViolation(at);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => visit(item, `${at}[${i}]`, checkKeys, false));
    return;
  }
  if (typeof value !== 'object' || value === null) return;
  for (const [key, item] of Object.entries(value)) {
    const here = `${at}.${key}`;
    const owned = gitlabTop && GITLAB_OWNED_KEYS.has(key);
    if (checkKeys && !owned && idKey(key)) throw new NamesOnlyViolation(here);
    visit(item, here, checkKeys && !owned, false);
  }
}

export function inspectMcpResult(kind: 'task' | 'gitlab', value: unknown): void {
  visit(value, '$', true, kind === 'gitlab');
}
