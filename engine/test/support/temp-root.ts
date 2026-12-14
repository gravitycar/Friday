import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT_ENV } from '../../src/paths.js';

let saved: { value: string | undefined } | undefined;

export function tempRoot(): string {
  saved ??= { value: process.env[ROOT_ENV] };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-test-'));
  process.env[ROOT_ENV] = dir;
  return dir;
}

export function restoreRoot(): void {
  if (!saved) return;
  if (saved.value === undefined) delete process.env[ROOT_ENV];
  else process.env[ROOT_ENV] = saved.value;
  saved = undefined;
}
