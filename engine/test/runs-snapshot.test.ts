import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { loadJob, type JobFile } from '../src/jobs/job-file.js';
import { snapshotsRoot } from '../src/paths.js';
import { JobSnapshotError, JobVersionUnavailableError } from '../src/runs/errors.js';
import { jobVersion, removeSnapshot, snapshotJob } from '../src/runs/job-snapshot.js';
import { runGit } from '../src/workspace/git.js';
import { AD_HOC_MD, makeJobCheckout } from './support/run-rig.js';
import { restoreRoot, tempRoot } from './support/temp-root.js';

const SKILL = '---\nname: x\ndescription: a skill\n---\nbody\n';

async function load(checkout: string): Promise<JobFile> {
  const loaded = await loadJob(checkout, 'ad-hoc');
  if (!loaded.ok) throw new Error('fixture job did not load');
  return loaded.job;
}

async function commitAll(checkout: string): Promise<void> {
  const git = (args: readonly string[]): Promise<string> =>
    runGit(['-C', checkout, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args]);
  await git(['add', '-A']);
  await git(['commit', '--quiet', '-m', 'more']);
}

async function checkoutWithSkills(): Promise<string> {
  const checkout = await makeJobCheckout();
  const folder = path.join(checkout, 'jobs', 'ad-hoc');
  fs.mkdirSync(path.join(folder, 'skills', 'x'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'skills', 'x', 'SKILL.md'), SKILL);
  fs.mkdirSync(path.join(folder, 'playbooks'));
  fs.writeFileSync(path.join(folder, 'playbooks', 'ion.md'), 'playbook\n');
  await commitAll(checkout);
  return checkout;
}

let snapDir: string;

beforeEach(() => {
  tempRoot();
  snapDir = path.join(snapshotsRoot(), 'tk_a-20261214160000-9f3c');
});

afterEach(async () => {
  await removeSnapshot(snapDir);
  restoreRoot();
});

describe('snapshotJob', () => {
  it('copies the job files into a read-only plugin folder', async () => {
    const checkout = await checkoutWithSkills();
    const job = await load(checkout);
    const snap = await snapshotJob(job, checkout, snapDir);
    assert.equal(fs.readFileSync(path.join(snapDir, 'job.md'), 'utf8'), job.text);
    assert.equal(fs.readFileSync(path.join(snapDir, 'skills', 'x', 'SKILL.md'), 'utf8'), SKILL);
    assert.equal(fs.readFileSync(path.join(snapDir, 'playbooks', 'ion.md'), 'utf8'), 'playbook\n');
    const manifest = JSON.parse(fs.readFileSync(path.join(snapDir, '.claude-plugin', 'plugin.json'), 'utf8')) as {
      name: string;
      version: string;
    };
    assert.equal(manifest.name, 'friday-ad-hoc');
    assert.equal(manifest.version, `0.0.0-${snap.commit.slice(0, 12)}`);
    assert.equal(snap.pluginName, 'friday-ad-hoc');
    assert.deepEqual(snap.skills, ['x']);
    assert.equal(fs.statSync(path.join(snapDir, 'job.md')).mode & 0o777, 0o444);
    assert.equal(fs.statSync(path.join(snapDir, 'skills')).mode & 0o777, 0o555);
    assert.throws(() => fs.writeFileSync(path.join(snapDir, 'new.md'), 'x'));
  });

  it('snapshots the last-good text and marks the folder dirty when the disk file differs', async () => {
    const checkout = await makeJobCheckout();
    const job = await load(checkout);
    fs.writeFileSync(job.file, `${AD_HOC_MD}\nbad edit\n`);
    const snap = await snapshotJob(job, checkout, snapDir);
    assert.equal(fs.readFileSync(path.join(snapDir, 'job.md'), 'utf8'), job.text);
    assert.equal(snap.dirty, true);
  });

  it('reports a clean committed job at HEAD', async () => {
    const checkout = await makeJobCheckout();
    const job = await load(checkout);
    const snap = await snapshotJob(job, checkout, snapDir);
    const head = (await runGit(['-C', checkout, 'rev-parse', 'HEAD'])).trim();
    assert.equal(snap.dirty, false);
    assert.equal(snap.commit, head);
  });

  it('marks the folder dirty for an uncommitted skill edit', async () => {
    const checkout = await checkoutWithSkills();
    const job = await load(checkout);
    fs.writeFileSync(path.join(checkout, 'jobs', 'ad-hoc', 'skills', 'x', 'SKILL.md'), `${SKILL}more\n`);
    assert.equal((await jobVersion(checkout, job)).dirty, true);
  });

  it('marks the folder dirty for an untracked file', async () => {
    const checkout = await makeJobCheckout();
    const job = await load(checkout);
    fs.writeFileSync(path.join(checkout, 'jobs', 'ad-hoc', 'extra.md'), 'x');
    assert.equal((await jobVersion(checkout, job)).dirty, true);
  });

  it('refuses a symlink inside playbooks and leaves a removable folder', async () => {
    const checkout = await makeJobCheckout();
    const job = await load(checkout);
    const playbooks = path.join(checkout, 'jobs', 'ad-hoc', 'playbooks');
    fs.mkdirSync(playbooks);
    fs.symlinkSync(path.join(os.homedir(), '.ssh'), path.join(playbooks, 'k'));
    await assert.rejects(snapshotJob(job, checkout, snapDir), JobSnapshotError);
  });

  it('refuses a symlinked skills folder', async () => {
    const checkout = await makeJobCheckout();
    const job = await load(checkout);
    fs.symlinkSync(os.tmpdir(), path.join(checkout, 'jobs', 'ad-hoc', 'skills'));
    await assert.rejects(snapshotJob(job, checkout, snapDir), JobSnapshotError);
  });

  it('refuses a skill that declares allowed-tools', async () => {
    const checkout = await checkoutWithSkills();
    const job = await load(checkout);
    fs.writeFileSync(
      path.join(checkout, 'jobs', 'ad-hoc', 'skills', 'x', 'SKILL.md'),
      '---\nname: x\nallowed-tools: Bash\n---\nbody\n',
    );
    await assert.rejects(snapshotJob(job, checkout, snapDir), /allowed-tools/);
  });

  it('refuses a skill that declares hooks', async () => {
    const checkout = await checkoutWithSkills();
    const job = await load(checkout);
    fs.writeFileSync(
      path.join(checkout, 'jobs', 'ad-hoc', 'skills', 'x', 'SKILL.md'),
      '---\nname: x\nhooks:\n  PreToolUse: []\n---\nbody\n',
    );
    await assert.rejects(snapshotJob(job, checkout, snapDir), /hooks/);
  });

  it('leaves a gitignored skill out of the snapshot and keeps the folder clean', async () => {
    const checkout = await checkoutWithSkills();
    fs.writeFileSync(path.join(checkout, '.gitignore'), 'hidden/\n');
    await commitAll(checkout);
    const job = await load(checkout);
    const hidden = path.join(checkout, 'jobs', 'ad-hoc', 'skills', 'hidden');
    fs.mkdirSync(hidden, { recursive: true });
    fs.writeFileSync(path.join(hidden, 'SKILL.md'), SKILL);
    const snap = await snapshotJob(job, checkout, snapDir);
    assert.equal(fs.existsSync(path.join(snapDir, 'skills', 'hidden', 'SKILL.md')), false);
    assert.deepEqual(snap.skills, ['x']);
    assert.equal(snap.dirty, false);
  });

  it('copies a non-ignored untracked skill and marks the run dirty', async () => {
    const checkout = await checkoutWithSkills();
    fs.writeFileSync(path.join(checkout, '.gitignore'), 'hidden/\n');
    await commitAll(checkout);
    const job = await load(checkout);
    const fresh = path.join(checkout, 'jobs', 'ad-hoc', 'skills', 'fresh');
    fs.mkdirSync(fresh, { recursive: true });
    fs.writeFileSync(path.join(fresh, 'SKILL.md'), SKILL);
    const snap = await snapshotJob(job, checkout, snapDir);
    assert.equal(fs.existsSync(path.join(snapDir, 'skills', 'fresh', 'SKILL.md')), true);
    assert.deepEqual([...snap.skills].sort(), ['fresh', 'x']);
    assert.equal(snap.dirty, true);
  });

  for (const key of ['allowed_tools', 'Allowed-Tools', ' allowed-tools']) {
    it(`refuses a skill that spells the key ${JSON.stringify(key)}`, async () => {
      const checkout = await checkoutWithSkills();
      const job = await load(checkout);
      fs.writeFileSync(
        path.join(checkout, 'jobs', 'ad-hoc', 'skills', 'x', 'SKILL.md'),
        `---\nname: x\n"${key}": Bash\n---\nbody\n`,
      );
      await assert.rejects(snapshotJob(job, checkout, snapDir), /allowed-tools/);
    });
  }

  it('refuses a skill that quotes the allowed-tools key', async () => {
    const checkout = await checkoutWithSkills();
    const job = await load(checkout);
    fs.writeFileSync(
      path.join(checkout, 'jobs', 'ad-hoc', 'skills', 'x', 'SKILL.md'),
      '---\nname: x\n"allowed-tools": Bash(*)\n---\nbody\n',
    );
    await assert.rejects(snapshotJob(job, checkout, snapDir), /allowed-tools/);
  });

  it('refuses a skill with flow-style front matter that declares allowed-tools', async () => {
    const checkout = await checkoutWithSkills();
    const job = await load(checkout);
    fs.writeFileSync(
      path.join(checkout, 'jobs', 'ad-hoc', 'skills', 'x', 'SKILL.md'),
      '---\n{name: x, allowed-tools: Bash}\n---\nbody\n',
    );
    await assert.rejects(snapshotJob(job, checkout, snapDir), /allowed-tools/);
  });

  it('refuses a skill whose front matter does not parse', async () => {
    const checkout = await checkoutWithSkills();
    const job = await load(checkout);
    fs.writeFileSync(
      path.join(checkout, 'jobs', 'ad-hoc', 'skills', 'x', 'SKILL.md'),
      '---\nname: [unclosed\n---\nbody\n',
    );
    await assert.rejects(snapshotJob(job, checkout, snapDir), JobSnapshotError);
  });

  it('refuses a skill declaring allowed-tools with a byte order mark before the opening line', async () => {
    const checkout = await checkoutWithSkills();
    const job = await load(checkout);
    fs.writeFileSync(
      path.join(checkout, 'jobs', 'ad-hoc', 'skills', 'x', 'SKILL.md'),
      '\uFEFF---\nname: x\nallowed-tools: Bash\n---\nbody\n',
    );
    await assert.rejects(snapshotJob(job, checkout, snapDir), JobSnapshotError);
  });

  it('refuses a skill declaring allowed-tools with trailing spaces on the opening line', async () => {
    const checkout = await checkoutWithSkills();
    const job = await load(checkout);
    fs.writeFileSync(
      path.join(checkout, 'jobs', 'ad-hoc', 'skills', 'x', 'SKILL.md'),
      '--- \nname: x\nallowed-tools: Bash\n---\nbody\n',
    );
    await assert.rejects(snapshotJob(job, checkout, snapDir), JobSnapshotError);
  });

  it('refuses a skill declaring allowed-tools with a merge key', async () => {
    const checkout = await checkoutWithSkills();
    const job = await load(checkout);
    fs.writeFileSync(
      path.join(checkout, 'jobs', 'ad-hoc', 'skills', 'x', 'SKILL.md'),
      '---\nb: &b {allowed-tools: Bash}\n<<: *b\nname: x\n---\nbody\n',
    );
    await assert.rejects(snapshotJob(job, checkout, snapDir), JobSnapshotError);
  });

  it('refuses a skill declaring allowed-tools with CRLF line endings', async () => {
    const checkout = await checkoutWithSkills();
    const job = await load(checkout);
    fs.writeFileSync(
      path.join(checkout, 'jobs', 'ad-hoc', 'skills', 'x', 'SKILL.md'),
      '---\r\nname: x\r\nallowed-tools: Bash\r\n---\r\nbody\r\n',
    );
    await assert.rejects(snapshotJob(job, checkout, snapDir), JobSnapshotError);
  });

  it('refuses a skill declaring allowed-tools with front matter that is never closed', async () => {
    const checkout = await checkoutWithSkills();
    const job = await load(checkout);
    fs.writeFileSync(path.join(checkout, 'jobs', 'ad-hoc', 'skills', 'x', 'SKILL.md'), '---\nname: x\nbody\n');
    await assert.rejects(snapshotJob(job, checkout, snapDir), JobSnapshotError);
  });

  it('accepts a skill with CRLF front matter and no allowed-tools', async () => {
    const checkout = await checkoutWithSkills();
    const job = await load(checkout);
    fs.writeFileSync(
      path.join(checkout, 'jobs', 'ad-hoc', 'skills', 'x', 'SKILL.md'),
      '---\r\nname: x\r\ndescription: fine\r\n---\r\nbody\r\n',
    );
    assert.deepEqual((await snapshotJob(job, checkout, snapDir)).skills, ['x']);
  });

  it('accepts a skill that mentions allowed tools only in its body', async () => {
    const checkout = await checkoutWithSkills();
    const job = await load(checkout);
    fs.writeFileSync(
      path.join(checkout, 'jobs', 'ad-hoc', 'skills', 'x', 'SKILL.md'),
      '---\nname: x\ndescription: fine\n---\nThis skill explains allowed tools and allowed-tools: Bash.\n---\n<<: x\n',
    );
    assert.deepEqual((await snapshotJob(job, checkout, snapDir)).skills, ['x']);
  });

  it('refuses a skill folder with an invalid name', async () => {
    const checkout = await makeJobCheckout();
    const job = await load(checkout);
    const bad = path.join(checkout, 'jobs', 'ad-hoc', 'skills', 'Bad_Name');
    fs.mkdirSync(bad, { recursive: true });
    fs.writeFileSync(path.join(bad, 'SKILL.md'), SKILL);
    await assert.rejects(snapshotJob(job, checkout, snapDir), JobSnapshotError);
  });

  it('refuses a job folder over 20 MiB', async () => {
    const checkout = await makeJobCheckout();
    const job = await load(checkout);
    const playbooks = path.join(checkout, 'jobs', 'ad-hoc', 'playbooks');
    fs.mkdirSync(playbooks);
    fs.writeFileSync(path.join(playbooks, 'big.bin'), Buffer.alloc(21 * 1024 * 1024));
    await assert.rejects(snapshotJob(job, checkout, snapDir), /20 MiB/);
  });

  it('throws when the checkout is not a repository', async () => {
    const checkout = await makeJobCheckout();
    const job = await load(checkout);
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-norepo-'));
    await assert.rejects(snapshotJob(job, bare, snapDir), JobVersionUnavailableError);
  });

  it('refuses a snapshot path outside the work root', async () => {
    const checkout = await makeJobCheckout();
    const job = await load(checkout);
    await assert.rejects(snapshotJob(job, checkout, 'relative/dir'));
  });

  it('removes the read-only tree', async () => {
    const checkout = await checkoutWithSkills();
    const job = await load(checkout);
    await snapshotJob(job, checkout, snapDir);
    await removeSnapshot(snapDir);
    assert.equal(fs.existsSync(snapDir), false);
  });
});
