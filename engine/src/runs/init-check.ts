import fs from 'node:fs';
import type { InitInfo } from './stream.js';

export const BUILTIN_PLUGIN_PREFIX = 'cc-plugin-';

export interface InitExpectation {
  plugins: readonly { name: string; skills: readonly string[] }[];
  mcpServers: readonly string[];
  cwd: string;
  resolveCwd?: (p: string) => string;
}

function real(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

export function checkInit(init: InitInfo, exp: InitExpectation): string[] {
  const problems: string[] = [];
  const expected = new Set(exp.plugins.map((p) => p.name));
  for (const name of init.plugins) {
    if (!expected.has(name) && !name.startsWith(BUILTIN_PLUGIN_PREFIX))
      problems.push(`The plugin ${name} loaded, and it is not one this run expects.`);
  }
  for (const plugin of exp.plugins) {
    if (!init.plugins.includes(plugin.name)) problems.push(`The expected plugin ${plugin.name} did not load.`);
    for (const skill of plugin.skills) {
      if (!init.skills.includes(`${plugin.name}:${skill}`))
        problems.push(`The skill ${plugin.name}:${skill} did not load.`);
    }
  }
  if (init.pluginErrors.length > 0)
    problems.push(`Claude reported plugin errors: ${JSON.stringify(init.pluginErrors).slice(0, 300)}.`);
  if (init.mcpServerErrors.length > 0)
    problems.push(`Claude reported MCP server errors: ${JSON.stringify(init.mcpServerErrors).slice(0, 300)}.`);
  const wanted = new Set(exp.mcpServers);
  for (const server of init.mcpServers) {
    if (!wanted.has(server.name)) problems.push(`The MCP server ${server.name} loaded, and it is not expected.`);
    else if (server.status !== 'connected')
      problems.push(`The MCP server ${server.name} has status ${server.status}, not connected.`);
  }
  for (const name of wanted) {
    if (!init.mcpServers.some((s) => s.name === name)) problems.push(`The MCP server ${name} did not load.`);
  }
  if (init.permissionMode !== 'dontAsk')
    problems.push(`The permission mode is ${init.permissionMode ?? 'missing'}, not dontAsk.`);
  const resolve = exp.resolveCwd ?? real;
  if (init.cwd === null || resolve(init.cwd) !== resolve(exp.cwd))
    problems.push(`The working folder is ${init.cwd ?? 'missing'}, not ${exp.cwd}.`);
  return problems;
}
