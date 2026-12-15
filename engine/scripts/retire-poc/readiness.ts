import fs from 'node:fs/promises';
import path from 'node:path';
import { appSupportDir } from '../../src/paths.js';

export class NotReadyError extends Error {}

const STAMP_RE = /^\d{12}$/;

export async function assertAcceptanceReady(
  root: string = path.join(appSupportDir(), 'acceptance'),
): Promise<{ stamp: string; report: string }> {
  let names: string[] = [];
  try {
    names = (await fs.readdir(root)).filter((n) => STAMP_RE.test(n)).sort();
  } catch {
    names = [];
  }
  const stamp = names[names.length - 1];
  if (stamp === undefined) throw new NotReadyError('No acceptance report. Run npm run acceptance first.');
  const dir = path.join(root, stamp);
  const fail = (reason: string): never => {
    throw new NotReadyError(`The newest acceptance session ${dir} is not ready: ${reason}`);
  };
  let json: { verdict?: unknown };
  try {
    json = JSON.parse(await fs.readFile(path.join(dir, 'report.json'), 'utf8')) as { verdict?: unknown };
  } catch {
    return fail('report.json is missing or unreadable.');
  }
  if (json.verdict !== 'ready') fail(`the verdict is ${String(json.verdict)}.`);
  let report: string;
  try {
    report = await fs.readFile(path.join(dir, 'report.md'), 'utf8');
  } catch {
    return fail('report.md is missing.');
  }
  if (report.includes('Not ready for FRI-30')) fail('the report says it is not ready.');
  if (/\[ \]/.test(report)) fail('a manual item is not ticked.');
  return { stamp, report: path.join(dir, 'report.md') };
}
