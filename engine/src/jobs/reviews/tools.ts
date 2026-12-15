import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runCommandOk } from '../../exec.js';

export const REVIEWER_TOOL_DIRS: readonly string[] = [
  '/opt/homebrew/bin',
  '/usr/local/bin',
  path.join(os.homedir(), '.local', 'bin'),
];

export interface ReviewerTools {
  pathDirs: readonly string[];
}

export class ReviewerToolMissingError extends Error {
  override get name(): string {
    return this.constructor.name;
  }
}

const PYTHON_PROBE = "import sys; print('%d.%d' % sys.version_info[:2])";
const PROBE_TIMEOUT_MS = 5000;

function atLeast310(version: string): boolean {
  const m = /^(\d+)\.(\d+)$/.exec(version.trim());
  if (m === null) return false;
  const major = Number(m[1]);
  return major > 3 || (major === 3 && Number(m[2]) >= 10);
}

async function isExecutable(file: string): Promise<boolean> {
  try {
    await fs.access(file, fs.constants.X_OK);
    return (await fs.stat(file)).isFile();
  } catch {
    return false;
  }
}

export async function resolveReviewerTools(
  opts: { dirs?: readonly string[]; run?: typeof runCommandOk } = {},
): Promise<ReviewerTools> {
  const dirs = opts.dirs ?? REVIEWER_TOOL_DIRS;
  const run = opts.run ?? runCommandOk;
  const missing = (tool: string): ReviewerToolMissingError =>
    new ReviewerToolMissingError(`Friday's Reviews job needs ${tool} in ${dirs.join(', ')}.`);

  let python: string | null = null;
  for (const dir of dirs) {
    const file = path.join(dir, 'python3');
    if (!(await isExecutable(file))) continue;
    try {
      const out = await run(file, ['-c', PYTHON_PROBE], { timeoutMs: PROBE_TIMEOUT_MS });
      if (atLeast310(out)) {
        python = dir;
        break;
      }
    } catch {
      continue;
    }
  }
  if (python === null)
    throw new ReviewerToolMissingError(`Friday's Reviews job needs python3 3.10 or newer in ${dirs.join(', ')}.`);

  const found: string[] = [python];
  for (const tool of ['codex', 'glab']) {
    let dir: string | null = null;
    for (const candidate of dirs) {
      if (await isExecutable(path.join(candidate, tool))) {
        dir = candidate;
        break;
      }
    }
    if (dir === null) throw missing(tool);
    found.push(dir);
  }
  return { pathDirs: [...new Set(found)] };
}
