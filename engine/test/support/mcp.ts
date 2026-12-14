import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { EngineClient } from '../../src/api/client.js';
import type { JobMode } from '../../src/api/contract.js';
import { createMcpServer } from '../../src/mcp/server.js';
import type { TaskRecord } from '../../src/store/index.js';
import { testApi, type ApiRig, type ApiRigOptions } from './api.js';

export interface McpRig extends ApiRig {
  pipelines: TaskRecord;
  boundRun: (task?: TaskRecord, mode?: JobMode) => { token: string; runId: number };
  engine: (binding?: string) => EngineClient;
  tools: (binding?: string) => Promise<Client>;
}

export async function testMcp(o: ApiRigOptions = {}): Promise<McpRig> {
  const rig = await testApi(o);
  const pipelines = rig.store.tasks.create({
    job: 'pipelines',
    ref: 'metarouter/ion!4657',
    subject: 'failed unit tests',
    created_by: 'job',
  });
  const open: { close: () => Promise<void> }[] = [];
  const boundRun = (task: TaskRecord = pipelines, mode: JobMode = 'live'): { token: string; runId: number } => {
    const run = rig.store.runs.start({
      task: task.handle,
      host: 'mac',
      folder: '/tmp/x',
      job_commit: 'abcdef0123',
      job_folder_dirty: false,
    });
    const binding = rig.bindings.issue({ task: task.handle, runId: run.id, job: task.job, runMode: mode });
    return { token: binding.token, runId: run.id };
  };
  const engine = (binding?: string): EngineClient => {
    const client = new EngineClient({
      socketPath: rig.socketPath,
      timeoutMs: 5_000,
      ...(binding === undefined ? {} : { binding }),
    });
    open.push(client);
    return client;
  };
  const tools = async (binding?: string): Promise<Client> => {
    const server = createMcpServer({ socketPath: rig.socketPath, ...(binding === undefined ? {} : { binding }) });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '0' });
    await Promise.all([server.connect(a), client.connect(b)]);
    open.push(client);
    return client;
  };
  const close = rig.close;
  return {
    ...rig,
    pipelines,
    boundRun,
    engine,
    tools,
    close: async () => {
      for (const c of open) await c.close();
      await close();
    },
  };
}
