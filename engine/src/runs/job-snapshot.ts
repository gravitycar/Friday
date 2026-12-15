import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'yaml';
import type { JobKey } from '../api/contract.js';
import type { JobFile } from '../jobs/job-file.js';
import { assertWorkPath, runGit } from '../workspace/git.js';
import { JobSnapshotError, JobVersionUnavailableError } from './errors.js';

export interface JobSnapshot {
  dir: string;
  pluginName: string;
  skills: readonly string[];
  commit: string;
  dirty: boolean;
}

const MAX_SNAPSHOT_BYTES = 20 * 1024 * 1024;
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const COPIED_FOLDERS = ['skills', 'playbooks'];

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function jobPluginName(key: JobKey): string {
  return `friday-${key}`;
}

export async function jobVersion(checkout: string, job: JobFile): Promise<{ commit: string; dirty: boolean }> {
  const config = { 'core.symlinks': 'true' };
  let commit: string;
  let status: string;
  try {
    commit = (await runGit(['-C', checkout, 'rev-parse', 'HEAD'], { config })).trim();
    status = await runGit(['-C', checkout, 'status', '--porcelain', '--untracked-files=all', '--', `jobs/${job.key}`], {
      config,
    });
  } catch (e) {
    throw new JobVersionUnavailableError(checkout, e instanceof Error ? e.message : String(e));
  }
  let onDisk: string | null;
  try {
    onDisk = await fs.readFile(job.file, 'utf8');
  } catch {
    onDisk = null;
  }
  const dirty = status.trim() !== '' || onDisk === null || sha256(onDisk) !== sha256(job.text);
  return { commit, dirty };
}

interface Tally {
  ignored: ReadonlySet<string>;
  bytes: number;
  dirs: string[];
  files: string[];
}

async function ignoredFiles(checkout: string, job: JobFile): Promise<ReadonlySet<string>> {
  let out: string;
  try {
    out = await runGit(
      ['-C', checkout, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--', `jobs/${job.key}`],
      { config: { 'core.symlinks': 'true' } },
    );
  } catch (e) {
    throw new JobVersionUnavailableError(checkout, e instanceof Error ? e.message : String(e));
  }
  return new Set(
    out
      .split('\0')
      .filter((f) => f !== '')
      .map((f) => path.resolve(checkout, f)),
  );
}

function refuseSkill(skill: string, why: string): never {
  throw new JobSnapshotError(`The skill ${skill} ${why}, which a job may not do.`);
}

export function checkSkillFrontMatter(text: string, skill: string): void {
  const body = text.startsWith('\uFEFF') ? text.slice(1) : text;
  if (!body.startsWith('---')) return;
  const lines = body.split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
  if (!/^---[ \t]*$/.test(lines[0] as string) || !body.includes('\n'))
    refuseSkill(skill, 'has front matter that does not open cleanly');
  const close = lines.findIndex((l, i) => i > 0 && /^---[ \t]*$/.test(l));
  if (close === -1) refuseSkill(skill, 'has front matter that is never closed');
  const front = lines.slice(1, close).join('\n');
  if (/allowed[-_\s]*tools/i.test(front)) refuseSkill(skill, 'declares allowed-tools');
  if (/^\s*["']?<<["']?\s*:/m.test(front)) refuseSkill(skill, 'uses a YAML merge key in its front matter');
  let parsed: unknown;
  try {
    parsed = parse(front, { merge: true });
  } catch (e) {
    refuseSkill(skill, `has front matter that does not parse (${(e as Error).message.split('\n')[0]})`);
  }
  if (parsed === null || parsed === undefined) return;
  if (typeof parsed !== 'object' || Array.isArray(parsed)) refuseSkill(skill, 'has front matter that is not a mapping');
  for (const key of Object.keys(parsed)) {
    const norm = key.trim().toLowerCase().replace(/_/g, '-');
    if (norm === 'allowed-tools' || norm === '<<') refuseSkill(skill, 'declares allowed-tools');
    if (norm === 'hooks') refuseSkill(skill, 'declares hooks');
  }
}

async function copyTree(from: string, to: string, tally: Tally): Promise<void> {
  await fs.mkdir(to, { mode: 0o700 });
  tally.dirs.push(to);
  for (const entry of await fs.readdir(from)) {
    const source = path.join(from, entry);
    const target = path.join(to, entry);
    if (tally.ignored.has(path.resolve(source))) continue;
    const stat = await fs.lstat(source);
    if (stat.isDirectory()) {
      await copyTree(source, target, tally);
    } else if (stat.isFile()) {
      tally.bytes += stat.size;
      if (tally.bytes > MAX_SNAPSHOT_BYTES)
        throw new JobSnapshotError('The job folder is larger than 20 MiB, so it was not snapshotted.');
      await fs.copyFile(source, target);
      tally.files.push(target);
    } else {
      throw new JobSnapshotError(`${source} is a symlink or special file, so the job folder was not snapshotted.`);
    }
  }
}

async function readSkills(dir: string): Promise<string[]> {
  const root = path.join(dir, 'skills');
  let entries: string[];
  try {
    entries = await fs.readdir(root);
  } catch {
    return [];
  }
  const skills: string[] = [];
  for (const name of entries) {
    const folder = path.join(root, name);
    if (!(await fs.stat(folder)).isDirectory()) continue;
    if (!SKILL_NAME_RE.test(name)) throw new JobSnapshotError(`The skill folder name "${name}" is not valid.`);
    let text: string;
    try {
      text = await fs.readFile(path.join(folder, 'SKILL.md'), 'utf8');
    } catch {
      continue;
    }
    checkSkillFrontMatter(text, name);
    skills.push(name);
  }
  return skills.sort();
}

export async function snapshotJob(job: JobFile, checkout: string, dir: string): Promise<JobSnapshot> {
  assertWorkPath(dir);
  const { commit, dirty } = await jobVersion(checkout, job);
  await fs.mkdir(path.dirname(dir), { recursive: true, mode: 0o700 });
  await fs.mkdir(dir, { mode: 0o700 });
  const tally: Tally = { ignored: await ignoredFiles(checkout, job), bytes: 0, dirs: [dir], files: [] };
  await fs.writeFile(path.join(dir, 'job.md'), job.text, { mode: 0o444 });
  tally.files.push(path.join(dir, 'job.md'));
  for (const name of COPIED_FOLDERS) {
    const source = path.join(job.folder, name);
    const stat = await fs.lstat(source).catch(() => null);
    if (stat === null) continue;
    if (stat.isSymbolicLink() || !stat.isDirectory())
      throw new JobSnapshotError(`${source} is not a plain folder, so the job folder was not snapshotted.`);
    await copyTree(source, path.join(dir, name), tally);
  }
  const skills = await readSkills(dir);
  const manifestDir = path.join(dir, '.claude-plugin');
  await fs.mkdir(manifestDir, { mode: 0o700 });
  tally.dirs.push(manifestDir);
  const manifest = path.join(manifestDir, 'plugin.json');
  const pluginName = jobPluginName(job.key);
  await fs.writeFile(
    manifest,
    `${JSON.stringify({ name: pluginName, version: `0.0.0-${commit.slice(0, 12)}`, description: `Friday ${job.key} job skills` })}\n`,
    { mode: 0o444 },
  );
  tally.files.push(manifest);
  for (const file of tally.files) await fs.chmod(file, 0o444);
  for (const folder of [...tally.dirs].sort((a, b) => b.length - a.length)) await fs.chmod(folder, 0o555);
  return { dir, pluginName, skills, commit, dirty };
}

async function unlockTree(dir: string): Promise<void> {
  const stat = await fs.lstat(dir).catch(() => null);
  if (stat === null || !stat.isDirectory()) return;
  await fs.chmod(dir, 0o700);
  for (const entry of await fs.readdir(dir)) await unlockTree(path.join(dir, entry));
}

export async function removeSnapshot(dir: string): Promise<void> {
  await unlockTree(dir);
  await fs.rm(dir, { recursive: true, force: true });
}
