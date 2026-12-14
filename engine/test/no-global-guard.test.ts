import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listRepoFiles, repoRoot } from './support/repo-scan.js';

const here = path.dirname(fileURLToPath(import.meta.url));

test('the repo has no hooks.json and no plugin folder', async () => {
  const files = await listRepoFiles(await repoRoot(here));
  assert.deepEqual(
    files.filter((f) => path.basename(f) === 'hooks.json' || f.split('/').includes('.claude-plugin')),
    [],
  );
});

test('no project settings file in the repo mentions the guard or a hook', async () => {
  const root = await repoRoot(here);
  const files = (await listRepoFiles(root)).filter((f) => /(^|\/)\.claude\/settings[^/]*\.json$/.test(f));
  for (const f of files) {
    const text = fs.readFileSync(path.join(root, f), 'utf8');
    assert.ok(!/merge-guard/.test(text), `${f} names the guard`);
    assert.ok(!/"hooks"/.test(text), `${f} has hooks`);
  }
});

test('the user settings files hold no merge guard', () => {
  const claude = path.join(os.homedir(), '.claude');
  const files = ['settings.json', 'settings.local.json'].map((f) => path.join(claude, f));
  files.push(path.join(os.homedir(), '.claude.json'));
  for (const f of files) {
    if (!fs.existsSync(f)) continue;
    assert.ok(!/merge-guard/.test(fs.readFileSync(f, 'utf8')), `${f} names the guard`);
  }
});

test('the engine source writes no hooks file and nothing under the user claude folder', async () => {
  const root = await repoRoot(here);
  const src = (await listRepoFiles(root)).filter((f) => f.startsWith('engine/src/') && f.endsWith('.ts'));
  for (const f of src) {
    const text = fs.readFileSync(path.join(root, f), 'utf8');
    assert.ok(!/hooks\.json/.test(text), `${f} names hooks.json`);
    assert.ok(!/homedir\(\)[^\n]*\.claude\b/.test(text) || f.endsWith('merge-guard.ts'), `${f} touches ~/.claude`);
  }
});
