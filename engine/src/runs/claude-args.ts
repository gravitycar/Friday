import path from 'node:path';
import { MODEL_ALIASES } from '../jobs/registry.js';
import { RunLaunchError } from './errors.js';

export interface ClaudeArgsInput {
  settingsPath: string;
  mcpConfigPath: string | null;
  pluginDirs: readonly string[];
  model: string;
  budgetUsd: number;
  sessionName: string;
}

const SESSION_NAME_RE = /^[a-z0-9-]{1,80}$/;

function absolute(label: string, p: string): string {
  if (!path.isAbsolute(p)) throw new RunLaunchError(`${label} must be an absolute path, got "${p}"`);
  return p;
}

export function buildClaudeArgs(i: ClaudeArgsInput): string[] {
  absolute('settings path', i.settingsPath);
  if (i.mcpConfigPath !== null) absolute('MCP config path', i.mcpConfigPath);
  for (const dir of i.pluginDirs) absolute('plugin folder', dir);
  if (!Number.isFinite(i.budgetUsd) || i.budgetUsd <= 0)
    throw new RunLaunchError(`budget must be a number above 0, got ${String(i.budgetUsd)}`);
  if (!(MODEL_ALIASES as readonly string[]).includes(i.model))
    throw new RunLaunchError(`model must be one of ${MODEL_ALIASES.join(', ')}, got "${i.model}"`);
  if (!SESSION_NAME_RE.test(i.sessionName)) throw new RunLaunchError(`session name "${i.sessionName}" is not valid`);
  return [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--setting-sources',
    '',
    '--settings',
    i.settingsPath,
    '--permission-mode',
    'dontAsk',
    '--strict-mcp-config',
    ...(i.mcpConfigPath === null ? [] : ['--mcp-config', i.mcpConfigPath]),
    ...i.pluginDirs.flatMap((dir) => ['--plugin-dir', dir]),
    '--model',
    i.model,
    '--max-budget-usd',
    String(i.budgetUsd),
    '-n',
    i.sessionName,
  ];
}
