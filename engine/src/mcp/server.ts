import path from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  callEngine,
  EngineApiError,
  EngineProtocolError,
  EngineUnreachableError,
  type EngineClientOptions,
} from '../api/client.js';
import type { McpSession, MethodName } from '../api/contract.js';
import { createLogger, type Logger } from '../log.js';
import { logsDir } from '../paths.js';
import { inspectMcpResult, NamesOnlyViolation } from './names-only.js';
import { MCP_TOOLS, TASK_TOOLS, type McpToolDef } from './tools.js';
import { ENGINE_VERSION } from '../version.js';

export type EngineCall = (
  method: MethodName,
  params: Record<string, unknown>,
  opts?: EngineClientOptions,
) => Promise<unknown>;

export interface McpServerOptions {
  binding?: string;
  socketPath?: string;
  log?: Logger;
  call?: EngineCall;
}

const defaultCall: EngineCall = (method, params, opts) => callEngine(method, params as never, opts);

function errorResult(text: string): { isError: true; content: { type: 'text'; text: string }[] } {
  return { isError: true, content: [{ type: 'text', text }] };
}

export function createMcpServer(opts: McpServerOptions = {}): Server {
  const call = opts.call ?? defaultCall;
  const log = opts.log ?? createLogger({ name: 'mcp', sink: () => undefined });
  const options = (timeoutMs: number): EngineClientOptions => ({
    timeoutMs,
    ...(opts.socketPath === undefined ? {} : { socketPath: opts.socketPath }),
    ...(opts.binding === undefined ? {} : { binding: opts.binding }),
  });

  const server = new Server({ name: 'friday', version: ENGINE_VERSION }, { capabilities: { tools: {} } });

  const toolsForRun = async (): Promise<McpToolDef[]> => {
    const all = MCP_TOOLS.filter((t) => t.audience === 'run');
    try {
      const session = (await call('mcp.session', {}, options(10_000))) as McpSession;
      return all.filter((t) => t.name === 'gitlab_read' || session.actions.some((a) => a === t.name));
    } catch (err) {
      log.warn('could not read the run session; listing every run tool', { error: err });
      return [...all];
    }
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const tools = opts.binding === undefined ? [...TASK_TOOLS] : [...TASK_TOOLS, ...(await toolsForRun())];
    return {
      tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema as never })),
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const def = MCP_TOOLS.find((t) => t.name === request.params.name);
    if (def === undefined || (def.audience === 'run' && opts.binding === undefined)) {
      return errorResult(`Unknown tool: ${request.params.name}`);
    }
    const args = request.params.arguments ?? {};
    const { method, params } = def.toRequest(args);
    try {
      const result = await call(method, params, options(def.timeoutMs));
      inspectMcpResult(def.kind, result);
      return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
    } catch (err) {
      if (err instanceof EngineApiError) {
        const field = err.error.field;
        return errorResult(field === null ? err.message : `${err.message} (field: ${field})`);
      }
      if (err instanceof EngineUnreachableError) return errorResult("Friday's engine is not running.");
      if (err instanceof NamesOnlyViolation) {
        log.error('withheld a result with an internal task id', { tool: def.name, at: err.path });
        return errorResult('Friday withheld a result that contained an internal task id.');
      }
      if (err instanceof EngineProtocolError) {
        log.error('engine protocol error', { tool: def.name, error: err });
        return errorResult(`Friday's engine gave an answer this tool could not read: ${err.message}`);
      }
      log.error('tool call failed', { tool: def.name, error: err });
      return errorResult('Friday hit an unexpected error. The MCP log has the details.');
    }
  });

  return server;
}

export async function runMcpServer(opts: McpServerOptions = {}): Promise<void> {
  const ownLog = opts.log === undefined;
  const log = opts.log ?? createLogger({ name: 'mcp', file: path.join(logsDir(), 'mcp.log') });
  const server = createMcpServer({ ...opts, log });
  const transport = new StdioServerTransport();
  const ended = new Promise<void>((resolve) => {
    process.stdin.once('end', resolve);
    process.stdin.once('close', resolve);
  });
  await server.connect(transport);
  log.info('mcp server started', { bound: opts.binding !== undefined });
  await ended;
  await server.close();
  log.info('mcp server stopped');
  if (ownLog) await log.close();
}
