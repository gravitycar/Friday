import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { buildScenarioTrees } from '../scripts/friday-tests/check.js';
import { defaultRepoRoot } from '../scripts/friday-tests/config.js';
import {
  ALL_KEYS,
  DEFAULT_SET,
  SCENARIOS,
  branchName,
  scenarioOrder,
  stampOf,
} from '../scripts/friday-tests/scenarios.js';
import { directorySnapshot, lineOf, replaceOnce } from '../scripts/friday-tests/snapshot.js';

const baseFiles = (): Promise<ReadonlyMap<string, string>> =>
  directorySnapshot(path.join(defaultRepoRoot(), 'test-project')).files();

describe('fixture scenarios', () => {
  it('apply every branch and main edit to the real project files', async () => {
    const trees = buildScenarioTrees(await baseFiles());
    for (const key of ALL_KEYS) assert.ok(trees.has(key), key);
    assert.ok(trees.has('main-moved'));
    assert.ok(trees.get('stacked')?.has('src/receipt.ts'));
    assert.ok(trees.get('stacked')?.get('src/pricing.ts')?.includes('const rate'));
  });

  it('put each thread anchor on exactly one line of the branch file', async () => {
    const trees = buildScenarioTrees(await baseFiles());
    for (const scenario of Object.values(SCENARIOS)) {
      for (const thread of scenario.threads) {
        const text = trees.get(scenario.key)?.get(thread.path) ?? '';
        assert.ok(lineOf(text, thread.anchor, scenario.key) > 0);
      }
    }
  });

  it('start every thread body with the test marker', () => {
    for (const scenario of Object.values(SCENARIOS)) {
      for (const thread of scenario.threads) assert.ok(thread.body.startsWith('[friday-test] '));
    }
  });

  it('give comment-sorting one praise, one nit and one disapproval', () => {
    assert.deepEqual(SCENARIOS['comment-sorting'].threads.map((t) => t.kind).sort(), ['disapproval', 'nit', 'praise']);
  });

  it('collide only in the conflict scenario', () => {
    const overlap = (key: keyof typeof SCENARIOS): string[] => {
      const s = SCENARIOS[key];
      const main = new Set(s.mainEdits.map((e) => e.path));
      return s.branchEdits.map((e) => e.path).filter((p) => main.has(p));
    };
    assert.deepEqual(overlap('behind-only'), []);
    assert.ok(overlap('conflict').length > 0);
    assert.deepEqual(
      ALL_KEYS.filter((k) => overlap(k).length > 0),
      ['conflict'],
    );
  });

  it('list Mike as reviewer only on review-target', () => {
    assert.deepEqual(
      ALL_KEYS.filter((k) => SCENARIOS[k].reviewerIsMike),
      ['review-target'],
    );
  });

  it('seed four scenarios by default and put a base first', () => {
    assert.deepEqual([...DEFAULT_SET], ['review-target', 'comment-sorting', 'behind-only', 'conflict']);
    assert.deepEqual(scenarioOrder(['stacked']), ['conflict', 'stacked']);
    assert.deepEqual(scenarioOrder(['stacked', 'conflict']), ['conflict', 'stacked']);
  });

  it('name branches from the key and a UTC stamp', () => {
    const stamp = stampOf(new Date('2026-12-14T09:30:45Z'));
    assert.equal(stamp, '202612140930');
    assert.equal(branchName('review-target', stamp), 'fx/review-target-202612140930');
    assert.equal(branchName('failing-pipeline', stamp), 'fx/pipeline-202612140930');
  });

  it('fail loudly when the base text drifts', () => {
    assert.throws(() => replaceOnce('abc', 'zzz', 'y', 'conflict src/pricing.ts'), /conflict src\/pricing\.ts/);
    assert.throws(() => replaceOnce('aa', 'a', 'b', 'x'), /more than one/);
    assert.throws(() => lineOf('a\nb', 'zz', 'where'), /where/);
  });
});
