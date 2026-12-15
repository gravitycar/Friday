import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import { JobSnapshotError } from '../../runs/errors.js';
import { checkSkillFrontMatter } from '../../runs/job-snapshot.js';
import { assertWorkPath } from '../../workspace/git.js';

export const REVIEWER_PLUGIN_KEY = 'metarouter-claude-plugin@metarouter';
export const REVIEWER_SKILL = 'code-reviewer-metarouter';
export const REVIEWER_PLUGIN_NAME = 'friday-reviewer';

const MAX_FILES = 2000;
const MAX_BYTES = 20 * 1024 * 1024;
const ALLOWED_FRONT_MATTER_KEYS: ReadonlySet<string> = new Set(['name', 'description']);
const SKIPPED_FOLDERS = new Set(['tests', '__pycache__']);
const INSTALL_HELP = "Install the MetaRouter Claude plugin for Mike's user.";

export class ReviewerSkillError extends Error {
  override get name(): string {
    return this.constructor.name;
  }
}

export interface ReviewerSkillSource {
  pluginRoot: string;
  skillDir: string;
  version: string;
}

export interface ReviewerSkillSnapshot {
  dir: string;
  skillDir: string;
  version: string;
}

interface InstallEntry {
  scope?: unknown;
  installPath?: unknown;
  version?: unknown;
}

export async function findReviewerSkill(opts: { home?: string } = {}): Promise<ReviewerSkillSource> {
  const home = opts.home ?? os.homedir();
  const file = path.join(home, '.claude', 'plugins', 'installed_plugins.json');
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (e) {
    throw new ReviewerSkillError(`Friday could not read ${file}: ${(e as Error).message}. ${INSTALL_HELP}`);
  }
  const plugins = (parsed as { plugins?: Record<string, unknown> } | null)?.plugins;
  const entries = plugins?.[REVIEWER_PLUGIN_KEY];
  const entry = (Array.isArray(entries) ? (entries as InstallEntry[]) : []).find((e) => e.scope === 'user');
  if (entry === undefined)
    throw new ReviewerSkillError(`${REVIEWER_PLUGIN_KEY} is not installed for the user. ${INSTALL_HELP}`);
  if (typeof entry.installPath !== 'string' || !path.isAbsolute(entry.installPath))
    throw new ReviewerSkillError(`${REVIEWER_PLUGIN_KEY} has no absolute install path. ${INSTALL_HELP}`);
  const skillDir = path.join(entry.installPath, 'skills', REVIEWER_SKILL);
  const skillFile = path.join(skillDir, 'SKILL.md');
  const stat = await fs.stat(skillFile).catch(() => null);
  if (stat === null || !stat.isFile()) throw new ReviewerSkillError(`${skillFile} is missing. ${INSTALL_HELP}`);
  const version = typeof entry.version === 'string' && entry.version !== '' ? entry.version : 'unknown';
  return { pluginRoot: entry.installPath, skillDir, version };
}

interface Tally {
  files: string[];
  dirs: string[];
  bytes: number;
  root: string;
}

function inside(root: string, p: string): boolean {
  return p === root || p.startsWith(`${root}${path.sep}`);
}

function skipped(name: string, isDir: boolean): boolean {
  if (isDir) return SKIPPED_FOLDERS.has(name);
  return name === '.DS_Store' || name.endsWith('.pyc');
}

async function copyOne(from: string, to: string, size: number, tally: Tally): Promise<void> {
  tally.bytes += size;
  if (tally.files.length + 1 > MAX_FILES || tally.bytes > MAX_BYTES)
    throw new ReviewerSkillError('The reviewer skill is larger than 2,000 files or 20 MiB, so it was not copied.');
  await fs.copyFile(from, to);
  tally.files.push(to);
}

async function copyDir(from: string, to: string, stack: readonly string[], tally: Tally): Promise<void> {
  await fs.mkdir(to, { mode: 0o700 });
  tally.dirs.push(to);
  for (const entry of await fs.readdir(from)) {
    const source = path.join(from, entry);
    const target = path.join(to, entry);
    const lstat = await fs.lstat(source);
    let real = source;
    let stat = lstat;
    if (lstat.isSymbolicLink()) {
      real = await fs.realpath(source).catch(() => {
        throw new ReviewerSkillError(`The link ${source} in the reviewer skill points nowhere.`);
      });
      if (!inside(tally.root, real))
        throw new ReviewerSkillError(`The link ${source} in the reviewer skill points outside the plugin.`);
      stat = await fs.stat(real);
    }
    if (stat.isDirectory()) {
      if (skipped(entry, true)) continue;
      const realDir = lstat.isSymbolicLink() ? real : await fs.realpath(source);
      if (stack.includes(realDir))
        throw new ReviewerSkillError(`The link ${source} in the reviewer skill loops back on itself.`);
      await copyDir(source, target, [...stack, realDir], tally);
    } else if (stat.isFile()) {
      if (skipped(entry, false)) continue;
      await copyOne(real, target, stat.size, tally);
    } else {
      throw new ReviewerSkillError(`${source} in the reviewer skill is not a file, folder or link.`);
    }
  }
}

function checkFrontMatterKeys(text: string): void {
  const body = text.startsWith('\uFEFF') ? text.slice(1) : text;
  const lines = body.split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
  const close = lines.findIndex((l, i) => i > 0 && /^---[ \t]*$/.test(l));
  if (!body.startsWith('---') || close === -1)
    throw new ReviewerSkillError('The reviewer skill has no front matter, so it was not copied.');
  const parsed: unknown = parse(lines.slice(1, close).join('\n'));
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    throw new ReviewerSkillError('The reviewer skill has front matter that is not a mapping.');
  for (const key of Object.keys(parsed)) {
    if (!ALLOWED_FRONT_MATTER_KEYS.has(key))
      throw new ReviewerSkillError(
        `The reviewer skill declares the front matter key "${key}", which Friday does not allow. Only ${[...ALLOWED_FRONT_MATTER_KEYS].join(' and ')} are accepted.`,
      );
  }
}

export async function snapshotReviewerSkill(src: ReviewerSkillSource, dir: string): Promise<ReviewerSkillSnapshot> {
  assertWorkPath(dir);
  const root = await fs.realpath(src.pluginRoot);
  const skillReal = await fs.realpath(src.skillDir);
  if (!inside(root, skillReal)) throw new ReviewerSkillError('The reviewer skill is not inside its plugin folder.');
  const skillText = await fs.readFile(path.join(src.skillDir, 'SKILL.md'), 'utf8');
  try {
    checkSkillFrontMatter(skillText, REVIEWER_SKILL);
  } catch (e) {
    if (e instanceof JobSnapshotError) throw new ReviewerSkillError(e.message);
    throw e;
  }
  checkFrontMatterKeys(skillText);
  const front = skillText.split(/\r?\n---/)[0] ?? '';
  if (!new RegExp(`^name:\\s*["']?${REVIEWER_SKILL}["']?\\s*$`, 'm').test(front))
    throw new ReviewerSkillError(`The reviewer skill's front matter does not name ${REVIEWER_SKILL}.`);
  await fs.mkdir(path.dirname(dir), { recursive: true, mode: 0o700 });
  await fs.mkdir(dir, { mode: 0o700 });
  const tally: Tally = { files: [], dirs: [dir], bytes: 0, root };
  const skillsDir = path.join(dir, 'skills');
  await fs.mkdir(skillsDir, { mode: 0o700 });
  tally.dirs.push(skillsDir);
  const target = path.join(skillsDir, REVIEWER_SKILL);
  await copyDir(src.skillDir, target, [skillReal], tally);
  const manifestDir = path.join(dir, '.claude-plugin');
  await fs.mkdir(manifestDir, { mode: 0o700 });
  tally.dirs.push(manifestDir);
  const manifest = path.join(manifestDir, 'plugin.json');
  await fs.writeFile(
    manifest,
    `${JSON.stringify({ name: REVIEWER_PLUGIN_NAME, version: src.version, description: "MetaRouter reviewer skill for Friday's Reviews job" })}\n`,
    { mode: 0o444 },
  );
  tally.files.push(manifest);
  for (const file of tally.files) await fs.chmod(file, 0o444);
  for (const folder of [...tally.dirs].sort((a, b) => b.length - a.length)) await fs.chmod(folder, 0o555);
  return { dir, skillDir: target, version: src.version };
}
