import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, it } from 'node:test';
import { inspectMcpResult, NamesOnlyViolation } from '../src/mcp/names-only.js';
import { testMcp } from './support/mcp.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

function dbFile(): string {
  const root = process.env['FRIDAY_ROOT'] ?? '';
  const found = fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).find((f) => f.endsWith('friday.db'));
  assert.ok(found, 'the test store file was not found');
  return path.join(root, found);
}

describe('inspectMcpResult', () => {
  it('refuses id and handle keys and task handle strings in a task result', () => {
    assert.throws(() => inspectMcpResult('task', { id: 3 }), NamesOnlyViolation);
    assert.throws(() => inspectMcpResult('task', { parent_handle: 'x' }), NamesOnlyViolation);
    assert.throws(() => inspectMcpResult('task', { notes: 'see tk_aaaaaaaaaaaaaaaa' }), NamesOnlyViolation);
    assert.doesNotThrow(() => inspectMcpResult('task', { name: 'Pipelines ion!4657', cost_usd: 1 }));
  });

  it('allows GitLab ids under data and detail but not task handles', () => {
    assert.doesNotThrow(() => inspectMcpResult('gitlab', { data: { id: 9, note_id: 4 }, truncated: false }));
    assert.doesNotThrow(() => inspectMcpResult('gitlab', { target: 't', detail: { note_id: 4 } }));
    assert.throws(() => inspectMcpResult('gitlab', { data: { x: 'tk_aaaaaaaaaaaaaaaa' } }), NamesOnlyViolation);
    assert.throws(() => inspectMcpResult('gitlab', { id: 1, data: {} }), NamesOnlyViolation);
  });
});

describe('names only through every tool', () => {
  it('returns no handle, id key or internal numeric id from any tool', async () => {
    const rig = await testMcp({ storeStart: '2026-12-14T16:00:00.000Z' });
    try {
      for (let i = 0; i < 40; i++) rig.adHoc(100 + i);
      const parent = rig.reviews(1);
      const child = rig.reviews(2, { parent: parent.handle });
      rig.withSession(child.handle, 'sess-9');
      const { token } = rig.boundRun(parent, 'dry-run');
      const db = new Database(dbFile(), { readonly: true });
      const ids = new Set<number>(
        [parent, child, rig.pipelines].map(
          (t) => (db.prepare('SELECT id FROM tasks WHERE handle = ?').get(t.handle) as { id: number }).id,
        ),
      );
      db.close();
      const texts: string[] = [];
      for (const binding of [undefined, token]) {
        const client = await rig.tools(binding);
        const calls: [string, Record<string, unknown>][] = [
          ['list_tasks', {}],
          ['get_task', { task: parent.name }],
          ['add_note', { task: parent.name, text: 'hello' }],
        ];
        if (binding === undefined) {
          calls.push(['create_task', { subject: 'mine', ref: 'sc-60', prompt: 'x' }]);
          calls.push(['get_task', { task: child.name }]);
        } else {
          calls.push(['retry_job', { job: 88 }]);
          calls.push(['gitlab_read', { path: 'projects/metarouter%2Fion/merge_requests/4657' }]);
          calls.push(['finish_task', { status: 'done-auto', notes: 'ok' }]);
        }
        for (const [name, args] of calls) {
          const res = await client.callTool({ name, arguments: args });
          const body = (res.content as { text: string }[])[0]?.text ?? '';
          assert.notEqual(res.isError, true, `${name}: ${body}`);
          texts.push(body);
        }
      }
      for (const body of texts) {
        assert.ok(!/tk_[a-z2-7]{16}/.test(body), body);
        const parsed = JSON.parse(body) as unknown;
        const outside = JSON.stringify(parsed, (k, v: unknown) => (k === 'data' || k === 'detail' ? undefined : v));
        assert.ok(!/"(id|handle|[a-z_]+_id|[a-z_]+_handle)":/.test(outside), outside);
        const numbers = [...outside.matchAll(/:\s*(\d+)\b/g)].map((m) => Number(m[1]));
        assert.ok(!numbers.some((n) => ids.has(n) && n > 40), outside);
      }
    } finally {
      await rig.close();
    }
  });
});
