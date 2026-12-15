import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { defaultRepoRoot } from '../scripts/friday-tests/config.js';
import { directorySnapshot } from '../scripts/friday-tests/snapshot.js';

const dir = path.join(defaultRepoRoot(), 'test-project');
const files = (): Promise<ReadonlyMap<string, string>> => directorySnapshot(dir).files();

describe('synthetic test project', () => {
  it('names no company project', async () => {
    const pattern = new RegExp(`\\b(${['metarouter', 'ion', 'roost'].join('|')})\\b`, 'i');
    for (const [name, text] of await files()) {
      if (name === 'package-lock.json') continue;
      assert.doesNotMatch(text, pattern, name);
    }
  });

  it('contains no token', async () => {
    const prefix = ['glpat', ''].join('-');
    for (const [name, text] of await files()) assert.ok(!text.includes(prefix), name);
  });

  it('is private with jest tests and no runtime dependencies', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as Record<string, unknown>;
    assert.equal(pkg['private'], true);
    assert.equal((pkg['scripts'] as Record<string, string>)['test'], 'jest');
    assert.equal(pkg['dependencies'], undefined);
  });

  it('runs CI only on pipeline fixture branches', () => {
    assert.ok(fs.readFileSync(path.join(dir, '.gitlab-ci.yml'), 'utf8').includes('^fx\\/pipeline-'));
  });

  it('tells agents how to install and test', () => {
    const notes = fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8');
    assert.ok(notes.includes('npm ci') && notes.includes('npm test'));
  });
});
