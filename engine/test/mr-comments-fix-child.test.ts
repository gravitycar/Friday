import assert from 'node:assert/strict';
import type { McpFixRequest } from '../src/api/contract.js';
import { afterEach, describe, it } from 'node:test';
import {
  FIX_LABEL,
  InvalidFixRequestError,
  MAX_PLAN_CHARS,
  createFixChild,
} from '../src/jobs/mr-comments/fix-child.js';
import { promptValues } from '../src/runs/prompt.js';
import { SHA_A, sortParent } from './support/mr-comments.js';
import { testStore } from './support/store.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

const fix = (threads: { thread: string; plan: string }[], summary = 'null check'): McpFixRequest =>
  ({ summary, threads }) as McpFixRequest;

describe('createFixChild', () => {
  it('creates a Bartleby child that keeps the parent branch and head', () => {
    const { store } = testStore();
    const parent = sortParent(store, ['aa', 'bb', 'cc']);
    const child = createFixChild(
      store,
      parent,
      fix([
        { thread: 'bb', plan: ' Rename x in src/a.ts; a.test.ts covers it. ' },
        { thread: 'aa', plan: 'Add a null check.' },
      ]),
    );
    assert.equal(child.name, 'Fix threads ion!5, null check');
    assert.ok(child.name.includes(FIX_LABEL));
    assert.equal(child.parent_handle, parent.handle);
    assert.equal(child.run_host, 'bartleby');
    assert.equal(child.created_by, 'job');
    assert.equal(child.status, 'new');
    assert.equal(child.ref, parent.ref);
    const v = promptValues(child);
    assert.equal(v['role'], 'fix');
    assert.equal(v['thread_ids'], 'bb,aa');
    assert.equal(
      v['fix_plan'],
      'Thread bb:\nRename x in src/a.ts; a.test.ts covers it.\n\nThread aa:\nAdd a null check.',
    );
    assert.equal(v['source_branch'], 'feat');
    assert.equal(v['target_branch'], 'master');
    assert.equal(v['head_sha'], SHA_A);
    assert.match(v['threads'] ?? '', /Thread aa/);
  });

  it('leaves the parent unchanged', () => {
    const { store } = testStore();
    const parent = sortParent(store, ['aa']);
    createFixChild(store, parent, fix([{ thread: 'aa', plan: 'p' }]));
    const after = store.tasks.get(parent.handle);
    assert.equal(after.status, parent.status);
    assert.equal(promptValues(after)['role'], 'sort');
  });

  const refused: [
    string,
    (s: ReturnType<typeof testStore>['store']) => {
      parent: ReturnType<typeof sortParent>;
      fix: ReturnType<typeof fix>;
    },
    RegExp,
  ][] = [
    [
      'a thread not in the parent',
      (s) => ({ parent: sortParent(s, ['aa']), fix: fix([{ thread: 'zz', plan: 'p' }]) }),
      /thread zz is not one of this task's threads/,
    ],
    [
      'a thread named twice',
      (s) => ({
        parent: sortParent(s, ['aa']),
        fix: fix([
          { thread: 'aa', plan: 'p' },
          { thread: 'aa', plan: 'q' },
        ]),
      }),
      /named twice/,
    ],
    ['no threads', (s) => ({ parent: sortParent(s, ['aa']), fix: fix([]) }), /1 to 30 threads/],
    [
      '31 threads',
      (s) => {
        const ids = Array.from({ length: 31 }, (_, i) => `a${i}`);
        return { parent: sortParent(s, ids), fix: fix(ids.map((thread) => ({ thread, plan: 'p' }))) };
      },
      /1 to 30 threads/,
    ],
    [
      'an empty plan',
      (s) => ({ parent: sortParent(s, ['aa']), fix: fix([{ thread: 'aa', plan: '   ' }]) }),
      /plan for thread aa/,
    ],
    [
      'a plan over the limit',
      (s) => ({ parent: sortParent(s, ['aa']), fix: fix([{ thread: 'aa', plan: 'x'.repeat(MAX_PLAN_CHARS + 1) }]) }),
      /plan for thread aa/,
    ],
    [
      'a parent in the fix role',
      (s) => ({ parent: sortParent(s, ['aa'], { values: { role: 'fix' } }), fix: fix([{ thread: 'aa', plan: 'p' }]) }),
      /only a sort run/,
    ],
  ];
  for (const [name, build, re] of refused) {
    it(`refuses ${name} and creates no child`, () => {
      const { store } = testStore();
      const c = build(store);
      assert.throws(
        () => createFixChild(store, c.parent, c.fix),
        (e: unknown) => e instanceof InvalidFixRequestError && re.test(e.message),
      );
      assert.deepEqual(store.tasks.children(c.parent.handle), []);
    });
  }

  it('accepts exactly the plan limit', () => {
    const { store } = testStore();
    const parent = sortParent(store, ['aa']);
    const child = createFixChild(store, parent, fix([{ thread: 'aa', plan: 'x'.repeat(MAX_PLAN_CHARS) }]));
    assert.equal(child.status, 'new');
  });

  it('refuses a second fix task while one is open', () => {
    const { store } = testStore();
    const parent = sortParent(store, ['aa', 'bb']);
    createFixChild(store, parent, fix([{ thread: 'aa', plan: 'p' }]));
    assert.throws(
      () => createFixChild(store, parent, fix([{ thread: 'bb', plan: 'p' }], 'other')),
      /already has an open fix task/,
    );
  });

  it('refuses a task of another job and a child task', () => {
    const { store } = testStore();
    const other = store.tasks.create({ job: 'pipelines', ref: 'metarouter/ion!5', subject: 's', created_by: 'job' });
    assert.throws(() => createFixChild(store, other, fix([{ thread: 'aa', plan: 'p' }])), InvalidFixRequestError);
    const parent = sortParent(store, ['aa']);
    const child = createFixChild(store, parent, fix([{ thread: 'aa', plan: 'p' }]));
    assert.throws(() => createFixChild(store, child, fix([{ thread: 'aa', plan: 'p' }])), /top-level/);
  });
});
