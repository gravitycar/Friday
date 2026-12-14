import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { defaultMcpLaunch } from '../src/mcp/launch.js';
import { ROOT_ENV } from '../src/paths.js';
import { testMcp } from './support/mcp.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

describe('friday mcp process', () => {
  it('serves the family of its bound task over stdio', async () => {
    const rig = await testMcp();
    const { token } = rig.boundRun();
    const launch = defaultMcpLaunch();
    const transport = new StdioClientTransport({
      command: launch.command,
      args: [...launch.args],
      env: { [ROOT_ENV]: process.env[ROOT_ENV] ?? '', FRIDAY_RUN_BINDING: token },
    });
    const client = new Client({ name: 'test', version: '0' });
    try {
      await client.connect(transport);
      const res = await client.callTool({ name: 'list_tasks', arguments: {} });
      const text = (res as { content: { text: string }[] }).content[0]?.text ?? '';
      assert.ok(text.includes(rig.pipelines.name));
    } finally {
      await client.close();
      await rig.close();
    }
  });

  it('exits 1 for a malformed binding', async () => {
    const launch = defaultMcpLaunch();
    const transport = new StdioClientTransport({
      command: launch.command,
      args: [...launch.args],
      env: { FRIDAY_RUN_BINDING: 'not-a-binding' },
    });
    const client = new Client({ name: 'test', version: '0' });
    await assert.rejects(client.connect(transport));
    await client.close();
  });
});
