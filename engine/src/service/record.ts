import fs from 'node:fs';
import { installRecordPath } from '../paths.js';

export class InstallRecordError extends Error {}

export interface InstallRecord {
  version: 1;
  label: string;
  plist: string;
  node: string;
  repo_root: string;
  command: string;
  poc_bin: string | null;
  path_env: string;
  installed_at: string;
}

const STRING_FIELDS = ['label', 'plist', 'node', 'repo_root', 'command', 'path_env', 'installed_at'] as const;

export function readInstallRecord(): InstallRecord | null {
  const file = installRecordPath();
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new InstallRecordError(`Cannot read the install record at ${file}: ${(e as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new InstallRecordError(`The install record at ${file} is not valid JSON: ${(e as Error).message}`);
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new InstallRecordError(`The install record at ${file} is not an object.`);
  }
  const rec = parsed as Record<string, unknown>;
  if (rec['version'] !== 1) throw new InstallRecordError(`The install record at ${file} has an unknown version.`);
  for (const f of STRING_FIELDS) {
    if (typeof rec[f] !== 'string') throw new InstallRecordError(`The install record at ${file} lacks "${f}".`);
  }
  if (rec['poc_bin'] !== null && typeof rec['poc_bin'] !== 'string') {
    throw new InstallRecordError(`The install record at ${file} has a bad "poc_bin".`);
  }
  return rec as unknown as InstallRecord;
}
