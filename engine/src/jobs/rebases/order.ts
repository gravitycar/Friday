import { formatMrRef } from '../../actions/refs.js';
import type { MR } from '../../gitlab/types.js';
import type { Logger } from '../../log.js';

export function parentRefs(mr: MR, project: string, mine: readonly MR[]): string[] {
  return mine
    .filter((a) => a.project_id === mr.project_id && a.iid !== mr.iid && a.source_branch === mr.target_branch)
    .map((a) => formatMrRef({ project, iid: a.iid }));
}

export function orderByParents<T extends { ref: string }>(
  items: readonly T[],
  parents: ReadonlyMap<string, readonly string[]>,
  log: Logger,
): T[] {
  const byRef = new Map(items.map((i) => [i.ref, i]));
  const done = new Set<string>();
  const visiting = new Set<string>();
  const out: T[] = [];
  const visit = (item: T): void => {
    if (done.has(item.ref)) return;
    if (visiting.has(item.ref)) {
      log.warn('parent cycle', { ref: item.ref });
      return;
    }
    visiting.add(item.ref);
    for (const p of parents.get(item.ref) ?? []) {
      const parent = byRef.get(p);
      if (parent !== undefined) visit(parent);
    }
    visiting.delete(item.ref);
    if (!done.has(item.ref)) {
      done.add(item.ref);
      out.push(item);
    }
  };
  for (const item of items) visit(item);
  return out;
}
