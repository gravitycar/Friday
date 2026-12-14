import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

function readVersion(): string {
  const file = fileURLToPath(new URL('../../package.json', import.meta.url));
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`Cannot read the engine version from ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const version = (parsed as { version?: unknown }).version;
  if (typeof version !== 'string' || version === '') {
    throw new Error(`The engine package file ${file} has no version`);
  }
  return version;
}

export const ENGINE_VERSION: string = readVersion();
