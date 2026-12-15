import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { MR } from '../src/gitlab/types.js';
import { createLogger } from '../src/log.js';
import { orderByParents, parentRefs } from '../src/jobs/rebases/order.js';

const mrOf = (iid: number, source: string, target: string, projectId = 1): MR =>
  ({ iid, project_id: projectId, source_branch: source, target_branch: target }) as unknown as MR;

const quiet = createLogger({ name: 'test', sink: () => undefined });

describe('parentRefs', () => {
  it('names the open MR whose branch this MR targets', () => {
    const a = mrOf(1, 'feat-a', 'master');
    const b = mrOf(2, 'feat-b', 'feat-a');
    assert.deepEqual(parentRefs(b, 'metarouter/ion', [a, b]), ['metarouter/ion!1']);
    assert.deepEqual(parentRefs(a, 'metarouter/ion', [a, b]), []);
  });

  it('ignores an MR in another project with the same branch name', () => {
    const a = mrOf(1, 'feat-a', 'master', 2);
    const b = mrOf(2, 'feat-b', 'feat-a', 1);
    assert.deepEqual(parentRefs(b, 'metarouter/ion', [a, b]), []);
  });

  it('does not count an MR as its own parent', () => {
    const a = mrOf(1, 'same', 'same');
    assert.deepEqual(parentRefs(a, 'metarouter/ion', [a]), []);
  });
});

describe('orderByParents', () => {
  const items = (...refs: string[]) => refs.map((ref) => ({ ref }));
  const refs = (list: { ref: string }[]) => list.map((i) => i.ref);

  it('puts a parent before its child', () => {
    const parents = new Map([['B', ['A']]]);
    assert.deepEqual(refs(orderByParents(items('B', 'A'), parents, quiet)), ['A', 'B']);
  });

  it('orders a chain of three', () => {
    const parents = new Map([
      ['C', ['B']],
      ['B', ['A']],
    ]);
    assert.deepEqual(refs(orderByParents(items('C', 'A', 'B'), parents, quiet)), ['A', 'B', 'C']);
  });

  it('keeps input order for unrelated items', () => {
    assert.deepEqual(refs(orderByParents(items('X', 'Y', 'Z'), new Map(), quiet)), ['X', 'Y', 'Z']);
  });

  it('keeps an item whose parent is not in the list where it is', () => {
    const parents = new Map([['B', ['gone']]]);
    assert.deepEqual(refs(orderByParents(items('B', 'A'), parents, quiet)), ['B', 'A']);
  });

  it('logs a cycle, keeps every item and never throws', () => {
    const lines: string[] = [];
    const log = createLogger({ name: 'test', sink: (l) => lines.push(l) });
    const parents = new Map([
      ['A', ['B']],
      ['B', ['A']],
    ]);
    const out = orderByParents(items('A', 'B'), parents, log);
    assert.deepEqual(refs(out).sort(), ['A', 'B']);
    assert.ok(lines.some((l) => l.includes('parent cycle')));
  });
});
