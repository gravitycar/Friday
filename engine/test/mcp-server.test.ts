import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { loadSchema } from '../src/api/schema.js';
import { MCP_TOOLS, TASK_TOOLS } from '../src/mcp/tools.js';
import { testMcp, type McpRig } from './support/mcp.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

async function withRig(fn: (rig: McpRig) => Promise<void>): Promise<void> {
  const rig = await testMcp();
  try {
    await fn(rig);
  } finally {
    await rig.close();
  }
}

function text(result: unknown): string {
  return (result as { content: { text: string }[] }).content[0]?.text ?? '';
}

describe('friday mcp server', () => {
  it('lists the five task tools to an unbound session', async () => {
    await withRig(async (rig) => {
      const { tools } = await (await rig.tools()).listTools();
      assert.deepEqual(tools.map((t) => t.name).sort(), [
        'add_note',
        'create_task',
        'finish_task',
        'get_task',
        'list_tasks',
      ]);
    });
  });

  it('lists gitlab_read and only the actions the job allows to a bound run', async () => {
    await withRig(async (rig) => {
      const { token } = rig.boundRun();
      const { tools } = await (await rig.tools(token)).listTools();
      const names = tools.map((t) => t.name);
      assert.ok(names.includes('gitlab_read'));
      assert.ok(names.includes('retry_job'));
      assert.ok(!names.includes('post_mr_comment'));
    });
  });

  it('offers no tool that merges, approves or closes', () => {
    for (const t of MCP_TOOLS) assert.ok(!/merge|approve|close/.test(t.name), t.name);
  });

  it('matches each task tool schema to its contract params', () => {
    const defs = loadSchema()['definitions'] as Record<string, { properties: Record<string, unknown> }>;
    const params: Record<string, string> = {
      create_task: 'McpCreateTaskParams',
      list_tasks: 'McpListTasksParams',
      get_task: 'McpTaskName',
      add_note: 'McpAddNoteParams',
      finish_task: 'McpFinishTaskParams',
    };
    const strip = (v: unknown): unknown =>
      JSON.parse(
        JSON.stringify(v, (k, x: unknown) => (k === 'description' || k === 'title' ? undefined : x)),
      ) as unknown;
    const resolve = (v: unknown): unknown => {
      if (Array.isArray(v)) return v.map(resolve);
      if (typeof v !== 'object' || v === null) return v;
      const o = v as Record<string, unknown>;
      if (typeof o['$ref'] === 'string') return resolve(defs[o['$ref'].split('/').pop() as string]);
      return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, resolve(x)]));
    };
    for (const tool of TASK_TOOLS) {
      const def = defs[params[tool.name] as string] as { properties: Record<string, unknown> };
      const props = (tool.inputSchema['properties'] ?? {}) as Record<string, unknown>;
      assert.deepEqual(Object.keys(props).sort(), Object.keys(def.properties).sort(), tool.name);
      for (const [k, v] of Object.entries(props)) {
        const want = strip(resolve(def.properties[k])) as Record<string, unknown>;
        assert.deepEqual(strip(v), want, `${tool.name}.${k}`);
      }
    }
  });

  it('runs a tool call through the engine and names the field of a refused argument', async () => {
    await withRig(async (rig) => {
      const client = await rig.tools();
      const ok = await client.callTool({ name: 'list_tasks', arguments: {} });
      assert.ok(text(ok).includes(rig.pipelines.name));
      const bad = await client.callTool({
        name: 'finish_task',
        arguments: { status: 'done', notes: 'x', force: true },
      });
      assert.equal(bad.isError, true);
      assert.ok(text(bad).includes('/force'));
    });
  });

  it('treats a run tool on an unbound session as unknown', async () => {
    await withRig(async (rig) => {
      const res = await (await rig.tools()).callTool({ name: 'gitlab_read', arguments: { path: 'projects' } });
      assert.equal(res.isError, true);
      assert.ok(text(res).includes('Unknown tool'));
    });
  });

  it('reports a stopped engine', async () => {
    const rig = await testMcp();
    const client = await rig.tools();
    await rig.server.stop();
    const res = await client.callTool({ name: 'list_tasks', arguments: {} });
    assert.equal(res.isError, true);
    assert.ok(text(res).includes('not running'));
    await rig.close();
  });
  it('lists the five task tools, gitlab_read and retry_job to a pipelines run and no more', async () => {
    await withRig(async (rig) => {
      const { token } = rig.boundRun();
      const { tools } = await (await rig.tools(token)).listTools();
      assert.deepEqual(tools.map((t) => t.name).sort(), [
        'add_note',
        'create_task',
        'finish_task',
        'get_task',
        'gitlab_read',
        'list_tasks',
        'retry_job',
      ]);
    });
  });

  it('only names task tools, gitlab_read and the seven GitLab actions, with no push tool', () => {
    const allowed = new Set([
      'create_task',
      'list_tasks',
      'get_task',
      'add_note',
      'finish_task',
      'gitlab_read',
      'reply_to_thread',
      'resolve_thread',
      'award_emoji',
      'post_review_note',
      'post_mr_comment',
      'retry_job',
      'rebase_mr',
    ]);
    assert.deepEqual(MCP_TOOLS.map((t) => t.name).sort(), [...allowed].sort());
    for (const t of MCP_TOOLS) assert.ok(!/push|force/.test(t.name), t.name);
  });

  it('turns a refused action into a normal result through a bound tool call', async () => {
    await withRig(async (rig) => {
      const { token } = rig.boundRun(rig.pipelines, 'dry-run');
      const res = await (await rig.tools(token)).callTool({ name: 'retry_job', arguments: { job: 88 } });
      assert.notEqual(res.isError, true);
      assert.equal((JSON.parse(text(res)) as { result: string }).result, 'would');
    });
  });

  it('reports an ended run as a tool error', async () => {
    await withRig(async (rig) => {
      const { token } = rig.boundRun();
      const client = await rig.tools(token);
      rig.bindings.revoke(token);
      const res = await client.callTool({ name: 'add_note', arguments: { text: 'late' } });
      assert.equal(res.isError, true);
      assert.ok(text(res).includes('has ended'));
    });
  });
});
