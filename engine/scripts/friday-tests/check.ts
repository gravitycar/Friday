import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runCommand, runCommandOk } from '../../src/exec.js';
import { ALL_KEYS, SCENARIOS, scenarioOrder } from './scenarios.js';
import { replaceOnce, type SnapshotSource } from './snapshot.js';

export type Tree = Map<string, string>;

export const RESOLVED_TREE = 'conflict-resolved';
export const MOVED_MAIN_TREE = 'main-moved';
export const BASE_TREE = 'main';

function applyEdits(tree: Tree, edits: readonly { path: string; apply: (b: string | undefined) => string }[]): void {
  for (const edit of edits) tree.set(edit.path, edit.apply(tree.get(edit.path)));
}

export function buildScenarioTrees(base: ReadonlyMap<string, string>): Map<string, Tree> {
  const trees = new Map<string, Tree>();
  trees.set(BASE_TREE, new Map(base));

  for (const key of scenarioOrder(ALL_KEYS)) {
    const scenario = SCENARIOS[key];
    const parent = scenario.base === 'main' ? (trees.get(BASE_TREE) as Tree) : (trees.get(scenario.base) as Tree);
    const tree = new Map(parent);
    applyEdits(tree, scenario.branchEdits);
    trees.set(key, tree);
  }

  const moved = new Map(base);
  for (const key of ALL_KEYS) applyEdits(moved, SCENARIOS[key].mainEdits);
  trees.set(MOVED_MAIN_TREE, moved);

  const resolved = new Map(trees.get(MOVED_MAIN_TREE) as Tree);
  const pricing = resolved.get('src/pricing.ts');
  if (pricing === undefined) throw new Error('src/pricing.ts is missing');
  resolved.set(
    'src/pricing.ts',
    replaceOnce(
      pricing,
      '  return Math.round(net * (1 - discountRate) * 100) / 100;',
      '  const rate = Math.min(Math.max(discountRate, 0), 0.5);\n  return Math.round(net * (1 - rate) * 100) / 100;',
      'conflict resolution',
    ),
  );
  const clampTests = (trees.get('conflict') as Tree).get('test/pricing.test.ts') ?? '';
  const clampBlock = clampTests.slice(clampTests.indexOf("describe('lineTotal discount clamp'"));
  resolved.set('test/pricing.test.ts', `${(resolved.get('test/pricing.test.ts') ?? '').trimEnd()}\n\n${clampBlock}`);
  trees.set(RESOLVED_TREE, resolved);
  return trees;
}

export function expectedToFail(name: string): boolean {
  return name === 'failing-pipeline';
}

async function writeTree(dir: string, tree: Tree): Promise<void> {
  for (const [rel, text] of tree) {
    const full = path.join(dir, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, text);
  }
}

export async function checkScenarios(snapshot: SnapshotSource, log: (line: string) => void): Promise<void> {
  const trees = buildScenarioTrees(await snapshot.files());
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-fixture-check-'));
  const failures: string[] = [];
  try {
    const cache = path.join(work, 'cache');
    await fs.mkdir(cache);
    await writeTree(cache, trees.get(BASE_TREE) as Tree);
    log('Installing dependencies once with npm ci');
    await runCommandOk('npm', ['ci', '--no-audit', '--no-fund'], { cwd: cache, timeoutMs: 300_000 });

    for (const [name, tree] of trees) {
      const dir = path.join(work, name);
      await fs.mkdir(dir);
      await writeTree(dir, tree);
      await fs.symlink(path.join(cache, 'node_modules'), path.join(dir, 'node_modules'));
      const result = await runCommand('npx', ['--no-install', 'jest'], { cwd: dir, timeoutMs: 300_000 });
      const passed = result.code === 0;
      const wanted = !expectedToFail(name);
      log(`${name}: tests ${passed ? 'pass' : 'fail'}${passed === wanted ? '' : ' (unexpected)'}`);
      if (passed !== wanted) failures.push(`${name}: tests ${passed ? 'passed' : 'failed'}, expected the opposite`);
    }
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
  if (failures.length > 0) throw new Error(`Scenario check failed:\n- ${failures.join('\n- ')}`);
}
