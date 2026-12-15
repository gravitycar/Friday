import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { ReviewerSkillError, findReviewerSkill, snapshotReviewerSkill } from '../src/jobs/reviews/reviewer-skill.js';
import { removeSnapshot } from '../src/runs/job-snapshot.js';
import { snapshotsRoot } from '../src/paths.js';
import { fakePluginInstall } from './support/reviews.js';
import { restoreRoot, tempRoot } from './support/temp-root.js';

afterEach(restoreRoot);

async function setup(opts: { skillText?: string } = {}) {
  const root = tempRoot();
  const home = path.join(root, 'home');
  const plugin = await fakePluginInstall(home, opts);
  const src = await findReviewerSkill({ home });
  return { root, home, plugin, src, dir: path.join(snapshotsRoot(), 'reviewer-test') };
}

describe('reviewer skill copy', () => {
  it('finds the installed skill and its version', async () => {
    const { plugin, src } = await setup();
    assert.equal(src.skillDir, plugin.skillDir);
    assert.equal(src.version, '0.22.1');
  });

  it('refuses when the plugin is not installed', async () => {
    const root = tempRoot();
    await assert.rejects(findReviewerSkill({ home: root }), ReviewerSkillError);
    await fs.mkdir(path.join(root, '.claude', 'plugins'), { recursive: true });
    await fs.writeFile(path.join(root, '.claude', 'plugins', 'installed_plugins.json'), '{"plugins":{}}');
    await assert.rejects(findReviewerSkill({ home: root }), /not installed/);
  });

  it('copies the skill with lib as real files, a manifest, and no tests or bytecode', async () => {
    const { src, dir } = await setup();
    const snap = await snapshotReviewerSkill(src, dir);
    const skill = snap.skillDir;
    assert.ok((await fs.lstat(path.join(skill, 'lib'))).isDirectory());
    assert.equal(await fs.readFile(path.join(skill, 'lib', 'x.py'), 'utf8'), 'X = 1\n');
    assert.ok((await fs.lstat(path.join(skill, 'scripts', 'review_diff.py'))).isFile());
    assert.deepEqual((await fs.readdir(skill)).sort(), ['SKILL.md', 'lib', 'scripts']);
    assert.deepEqual(await fs.readdir(path.join(skill, 'scripts')), ['review_diff.py']);
    const manifest = JSON.parse(await fs.readFile(path.join(dir, '.claude-plugin', 'plugin.json'), 'utf8')) as {
      name: string;
    };
    assert.equal(manifest.name, 'friday-reviewer');
    assert.equal((await fs.stat(path.join(skill, 'SKILL.md'))).mode & 0o777, 0o444);
    assert.equal((await fs.stat(path.join(skill, 'lib'))).mode & 0o777, 0o555);
    await removeSnapshot(dir);
    await assert.rejects(fs.stat(dir));
  });

  it('refuses a link that leaves the plugin', async () => {
    const { src, dir, plugin } = await setup();
    await fs.symlink('/etc', path.join(plugin.skillDir, 'outside'));
    await assert.rejects(snapshotReviewerSkill(src, dir), /points outside the plugin/);
  });

  it('refuses a link that loops', async () => {
    const { src, dir, plugin } = await setup();
    await fs.symlink('.', path.join(plugin.skillDir, 'loop'));
    await assert.rejects(snapshotReviewerSkill(src, dir), /loops back/);
  });

  it('refuses a skill that declares allowed-tools', async () => {
    const { src, dir } = await setup({
      skillText: '---\nname: code-reviewer-metarouter\nallowed-tools: Bash\n---\nBody\n',
    });
    await assert.rejects(snapshotReviewerSkill(src, dir), ReviewerSkillError);
  });

  it('refuses a skill that declares hooks', async () => {
    const { src, dir } = await setup({
      skillText: '---\nname: code-reviewer-metarouter\ndescription: x\nhooks:\n  PreToolUse: []\n---\nBody\n',
    });
    await assert.rejects(snapshotReviewerSkill(src, dir), /hooks/);
  });

  it('refuses a front matter key outside name and description', async () => {
    const { src, dir } = await setup({
      skillText: '---\nname: code-reviewer-metarouter\ndescription: x\nmodel: opus\n---\nBody\n',
    });
    await assert.rejects(snapshotReviewerSkill(src, dir), /"model"/);
  });

  it('refuses a destination path with a space', async () => {
    const { src, root } = await setup();
    await assert.rejects(snapshotReviewerSkill(src, path.join(root, 'a b')));
  });
});

describe('reviewer skill copy extras', () => {
  it('refuses a skill whose name is not the reviewer skill', async () => {
    const { src, dir } = await setup({ skillText: '---\nname: other\n---\nBody\n' });
    await assert.rejects(snapshotReviewerSkill(src, dir), ReviewerSkillError);
  });

  it('refuses a destination that already exists', async () => {
    const { src, dir } = await setup();
    await fs.mkdir(dir, { recursive: true });
    await assert.rejects(snapshotReviewerSkill(src, dir));
  });

  it('refuses a skill with a folder entry that is not a file, folder or link', async () => {
    const { src, dir, plugin } = await setup();
    await fs.symlink(path.join(plugin.skillDir, 'missing-target'), path.join(plugin.skillDir, 'dangling'));
    await assert.rejects(snapshotReviewerSkill(src, dir), ReviewerSkillError);
  });
});
