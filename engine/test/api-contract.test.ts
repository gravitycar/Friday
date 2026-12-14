import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { renderContractTypes } from '../scripts/api-codegen.js';
import { METHODS } from '../src/api/contract.js';
import { loadSchema, schemaPath } from '../src/api/schema.js';
import { compileAllDefinitions, ContractViolation, parseRequest, parseResponse } from '../src/api/validate.js';
import type { MethodName } from '../src/api/contract.js';
import { loadFixtures } from './support/contract-fixtures.js';

const fixtures = loadFixtures();
const HANDLE = /^tk_[a-z2-7]{16}$/;

function walk(value: unknown, visit: (key: string, v: unknown, parent: unknown) => void): void {
  if (Array.isArray(value)) {
    value.forEach((v) => walk(v, visit));
  } else if (typeof value === 'object' && value !== null) {
    for (const [k, v] of Object.entries(value)) {
      visit(k, v, value);
      walk(v, visit);
    }
  }
}

function withoutGitLabValues(f: { method: string; response: unknown }): unknown {
  if (f.method !== 'mcp.gitlabRead' && f.method !== 'mcp.action') return f.response;
  const copy = structuredClone(f.response) as { result?: Record<string, unknown> };
  if (copy.result !== undefined) {
    delete copy.result['data'];
    delete copy.result['detail'];
  }
  return copy;
}

describe('api contract', () => {
  it('compiles every definition under strict mode', () => {
    assert.ok(compileAllDefinitions().length > 30);
  });

  it('lists exactly the methods the engine type knows', () => {
    const defs = loadSchema()['definitions'] as Record<string, { enum: string[] }>;
    assert.deepEqual([...(defs['MethodName']?.enum ?? [])].sort(), [...METHODS].sort());
  });

  it('has a success fixture for every method and no stray folders', () => {
    const folders = new Set(fixtures.map((f) => f.method));
    for (const m of METHODS) {
      assert.ok(
        fixtures.some((f) => f.method === m && f.response.ok),
        `no success fixture for ${m}`,
      );
    }
    for (const folder of folders) assert.ok(folder === '_envelope' || (METHODS as string[]).includes(folder), folder);
  });

  it('accepts every valid request fixture', () => {
    for (const f of fixtures.filter((x) => x.request_valid)) {
      assert.doesNotThrow(() => parseRequest(JSON.stringify(f.request)), f.file);
    }
  });

  it('refuses every invalid request fixture with the recorded error', () => {
    for (const f of fixtures.filter((x) => !x.request_valid)) {
      assert.ok(!f.response.ok, f.file);
      const expected = f.response.ok ? undefined : f.response.error;
      const line = f.request_line ?? JSON.stringify(f.request);
      assert.throws(
        () => parseRequest(line),
        (e: unknown) =>
          e instanceof ContractViolation &&
          e.code === expected?.code &&
          e.field === expected.field &&
          e.rid === f.response.rid,
        f.file,
      );
    }
  });

  it('accepts every response fixture', () => {
    for (const f of fixtures) {
      const method = (f.method === '_envelope' ? 'engine.status' : f.method) as MethodName;
      const text = JSON.stringify(f.response);
      assert.doesNotThrow(() => parseResponse(text, method), f.file);
    }
  });

  it('echoes the request rid in each response', () => {
    for (const f of fixtures) {
      if (f.request_line !== undefined && f.response.rid === null) continue;
      const rid = f.request
        ? (f.request as { rid: string }).rid
        : (JSON.parse(f.request_line ?? '{}') as { rid: string }).rid;
      assert.equal(f.response.rid, rid, f.file);
    }
  });

  it('has no property named id or ending in _id', () => {
    walk(loadSchema(), (key, _v, parent) => {
      const props = (parent as { properties?: unknown }).properties;
      if (props && typeof props === 'object' && key === 'properties') {
        for (const name of Object.keys(props)) assert.ok(name !== 'id' && !name.endsWith('_id'), name);
      }
    });
  });

  it('uses only task handles and never an id key in fixtures', () => {
    for (const f of fixtures.filter((x) => x.request_valid)) {
      const mcp = f.method.startsWith('mcp.');
      walk([f.request, withoutGitLabValues(f)], (key, v) => {
        assert.ok(key !== 'id' && !key.endsWith('_id'), `${f.file}: ${key}`);
        if (!mcp && (key === 'handle' || key === 'task')) {
          if (typeof v === 'string') assert.match(v, HANDLE, f.file);
        }
      });
    }
  });

  it('keeps task names the same across fixtures', () => {
    const names = new Map<string, string>();
    for (const f of fixtures) {
      walk(f.response, (key, v, parent) => {
        if (key !== 'handle' || typeof v !== 'string') return;
        const name = (parent as { name?: unknown }).name;
        if (typeof name !== 'string') return;
        const seen = names.get(v);
        if (seen !== undefined) assert.equal(name, seen, `${f.file}: ${v}`);
        names.set(v, name);
      });
    }
    assert.ok(names.size >= 6);
  });

  it('keeps the generated types current', async () => {
    const committed = fs.readFileSync(
      path.join(import.meta.dirname, '../../src/api/generated/contract-types.ts'),
      'utf8',
    );
    assert.equal(await renderContractTypes(schemaPath()), committed);
  });

  it('writes every timestamp in canonical form', () => {
    const re = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
    for (const f of fixtures) {
      walk(f.response, (_k, v) => {
        if (typeof v === 'string' && re.test(v)) assert.equal(new Date(v).toISOString(), v, f.file);
      });
    }
  });
});
