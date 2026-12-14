import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export class ContractMissingError extends Error {}

let cached: Record<string, unknown> | undefined;

export function contractDir(): string {
  return fileURLToPath(new URL('../../../../contract/', import.meta.url));
}

export function schemaPath(): string {
  return path.join(contractDir(), 'friday-api.schema.json');
}

export function loadSchema(): Record<string, unknown> {
  if (cached) return cached;
  const file = schemaPath();
  try {
    cached = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch (e) {
    throw new ContractMissingError(`Cannot load the API contract at ${file}: ${(e as Error).message}`);
  }
  return cached;
}
