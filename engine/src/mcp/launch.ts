import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { McpLaunch } from '../runs/mcp-config.js';

export class McpLaunchMissingError extends Error {
  constructor(readonly file: string) {
    super(`The Friday MCP server entry point is missing: ${file}. Run npm run build in engine/.`);
  }
}

export function defaultMcpLaunch(): McpLaunch {
  const file = fileURLToPath(new URL('./main.js', import.meta.url));
  if (!fs.existsSync(file)) throw new McpLaunchMissingError(file);
  return { command: process.execPath, args: [file] };
}
