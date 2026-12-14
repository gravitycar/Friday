import fs from 'node:fs';
import path from 'node:path';
import type { ApiResponse } from '../../src/api/contract.js';
import { contractDir } from '../../src/api/schema.js';

export interface Fixture {
  file: string;
  method: string;
  description: string;
  request?: unknown;
  request_line?: string;
  request_valid: boolean;
  response: ApiResponse;
}

export function fixturesDir(): string {
  return path.join(contractDir(), 'fixtures');
}

function listJson(dir: string): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return listJson(full);
      return entry.name.endsWith('.json') ? [full] : [];
    })
    .sort();
}

function fail(file: string, why: string): never {
  throw new Error(`Bad fixture ${file}: ${why}`);
}

export function loadFixtures(): Fixture[] {
  const root = fixturesDir();
  return listJson(root).map((file) => {
    const rel = path.relative(root, file);
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    const allowed = new Set(['description', 'request', 'request_line', 'request_valid', 'response']);
    for (const key of Object.keys(raw)) if (!allowed.has(key)) fail(rel, `unexpected key ${key}`);
    if (typeof raw['description'] !== 'string' || raw['description'] === '') fail(rel, 'description is required');
    if ((raw['request'] === undefined) === (raw['request_line'] === undefined)) {
      fail(rel, 'exactly one of request and request_line is required');
    }
    if (raw['request_line'] !== undefined && typeof raw['request_line'] !== 'string')
      fail(rel, 'request_line must be text');
    if (raw['request_valid'] !== undefined && typeof raw['request_valid'] !== 'boolean')
      fail(rel, 'request_valid must be a boolean');
    if (typeof raw['response'] !== 'object' || raw['response'] === null) fail(rel, 'response is required');
    const folder = path.dirname(rel);
    return {
      file: rel,
      method: folder,
      description: raw['description'],
      request: raw['request'],
      request_line: raw['request_line'],
      request_valid: raw['request_valid'] ?? raw['request_line'] === undefined,
      response: raw['response'] as ApiResponse,
    };
  });
}
