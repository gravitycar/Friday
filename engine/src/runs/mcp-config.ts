import fs from 'node:fs/promises';
import path from 'node:path';
import { ROOT_ENV } from '../paths.js';
import { RunLaunchError } from './errors.js';

export interface McpLaunch {
  command: string;
  args: readonly string[];
}

export async function writeMcpConfig(file: string, launch: McpLaunch, bindingToken: string): Promise<void> {
  if (!path.isAbsolute(launch.command)) throw new RunLaunchError(`MCP command ${launch.command} must be absolute`);
  const root = process.env[ROOT_ENV];
  const env: Record<string, string> = { FRIDAY_RUN_BINDING: bindingToken };
  if (root !== undefined && root !== '') env[ROOT_ENV] = root;
  const config = { mcpServers: { friday: { type: 'stdio', command: launch.command, args: [...launch.args], env } } };
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await fs.writeFile(file, `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx', mode: 0o400 });
}
