import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCommandOk } from '../src/exec.js';
import { SCAN_ALLOWLIST } from './support/repo-scan-allowlist.js';
import { applyAllowlist, repoRoot, scanRepo, scanText } from './support/repo-scan.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const flag = ['--dangerously', 'skip', 'permissions'].join('-');
const bypassValue = ['bypass', 'Permissions'].join('');
const mergeWord = ['mer', 'ge'].join('');
const approveWord = ['appr', 'ove'].join('');
const autoMergeKey = ['merge', 'when', 'pipeline', 'succeeds'].join('_');
const closeWord = ['clo', 'se'].join('');

const rulesOf = (text: string): string[] => scanText('x.ts', text).map((h) => h.rule);

describe('repo scan rules', () => {
  it('flags the bypass flag with its line number', () => {
    const hits = scanText('x.ts', `a\nrun('${flag}')`);
    assert.deepEqual(
      hits.map((h) => [h.rule, h.line]),
      [['permission-bypass', 2]],
    );
  });

  it('flags the bypass setting value', () => {
    assert.deepEqual(rulesOf(`permissionMode: '${bypassValue}'`), ['permission-bypass']);
  });

  it('lets the disable-bypass settings key through', () => {
    assert.deepEqual(rulesOf('"disableBypassPermissionsMode": "disable"'), []);
  });

  it('flags merge endpoints and auto-merge keys', () => {
    assert.deepEqual(rulesOf('`/projects/${id}/merge_requests/${iid}/' + mergeWord + '`'), ['gitlab-merge']);
    assert.deepEqual(rulesOf(`${autoMergeKey}: true`), ['gitlab-merge']);
    assert.deepEqual(rulesOf(`base + '/${mergeWord}'`), ['gitlab-merge']);
  });

  it('flags approve endpoints and commands', () => {
    assert.deepEqual(rulesOf(`/merge_requests/5/${approveWord}`), ['gitlab-approve']);
    assert.deepEqual(rulesOf(`glab mr ${approveWord} 5`), ['gitlab-approve']);
  });

  it('flags close state events and commands', () => {
    assert.deepEqual(rulesOf(`state_event: '${closeWord}'`), ['gitlab-close']);
    assert.deepEqual(rulesOf(`glab mr ${closeWord} 5`), ['gitlab-close']);
  });

  it('allows read-only and unrelated text', () => {
    for (const text of ['merge_ref', '/approvals', '/unapprove', 'git merge main', 'this merge request']) {
      assert.deepEqual(rulesOf(text), [], text);
    }
  });
});

describe('allowlist', () => {
  const hit = { path: 'a.ts', line: 1, rule: 'gitlab-merge' as const, text: 't' };
  const entry = { path: 'a.ts', rules: ['gitlab-merge' as const], reason: 'test' };

  it('drops an exact path and rule match', () => {
    assert.equal(applyAllowlist([hit], [entry]).violations.length, 0);
  });

  it('is specific to the listed rule', () => {
    assert.equal(applyAllowlist([{ ...hit, rule: 'gitlab-close' }], [entry]).violations.length, 1);
  });

  it('reports entries with no matching hit', () => {
    assert.deepEqual(applyAllowlist([], [entry]).staleEntries, [entry]);
  });
});

describe('repo scanning', () => {
  function tempRepo(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-scan-'));
    return dir;
  }
  const git = (dir: string, ...args: string[]): Promise<string> => runCommandOk('git', ['-C', dir, ...args]);

  it('scans untracked files and skips ignored, docs and binary files', async () => {
    const dir = tempRepo();
    await git(dir, 'init', '-q');
    fs.writeFileSync(path.join(dir, '.gitignore'), 'ignored.ts\n');
    fs.mkdirSync(path.join(dir, 'docs'));
    const bad = `run('${flag}')\n`;
    fs.writeFileSync(path.join(dir, 'x.ts'), bad);
    fs.writeFileSync(path.join(dir, 'ignored.ts'), bad);
    fs.writeFileSync(path.join(dir, 'docs', 'a.md'), bad);
    fs.writeFileSync(path.join(dir, 'bin.dat'), Buffer.concat([Buffer.from([0]), Buffer.from(bad)]));
    const hits = await scanRepo(dir);
    assert.deepEqual(
      hits.map((h) => h.path),
      ['x.ts'],
    );
  });

  it('finds nothing in the scanner sources', () => {
    for (const file of ['repo-scan.ts', 'repo-scan-allowlist.ts']) {
      const text = fs.readFileSync(path.join(here, '..', '..', 'test', 'support', file), 'utf8');
      assert.deepEqual(scanText(file, text), [], file);
    }
  });

  it('finds nothing forbidden in the Friday repo', async () => {
    const root = await repoRoot(here);
    const { violations, staleEntries } = applyAllowlist(await scanRepo(root), SCAN_ALLOWLIST);
    const message = [
      ...violations.map((v) => `${v.path}:${v.line} ${v.rule} ${v.text}`),
      ...staleEntries.map((s) => `stale allowlist entry ${s.path}`),
    ].join('\n');
    assert.equal(message, '');
  });
});
