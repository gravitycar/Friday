import type { ServiceDeps } from './install.js';

export const MCP_SERVER_NAME = 'friday';

const NOT_REGISTERED_RE = new RegExp(
  `no mcp server (?:named ["']?${MCP_SERVER_NAME}["']?|found (?:with name|named)[: ]+["']?${MCP_SERVER_NAME}["']?)(?![\\w-])`,
  'i',
);

export class McpRegistrationError extends Error {}

function requireClaude(d: ServiceDeps): string {
  if (d.claudeBin === null) throw new McpRegistrationError('Claude Code was not found on PATH.');
  return d.claudeBin;
}

export async function unregisterMcp(d: ServiceDeps): Promise<void> {
  const claude = requireClaude(d);
  const r = await d.run(claude, ['mcp', 'remove', '--scope', 'user', MCP_SERVER_NAME]);
  if (r.code === 0) return;
  const text = `${r.stdout}\n${r.stderr}`;
  if (NOT_REGISTERED_RE.test(text)) return;
  throw new McpRegistrationError(`claude mcp remove failed (exit ${r.code}): ${text.trim()}`);
}

export async function registerMcp(d: ServiceDeps, commandPath: string): Promise<void> {
  const claude = requireClaude(d);
  await unregisterMcp(d);
  const r = await d.run(claude, ['mcp', 'add', '--scope', 'user', MCP_SERVER_NAME, '--', commandPath, 'mcp']);
  if (r.code !== 0) {
    throw new McpRegistrationError(`claude mcp add failed (exit ${r.code}): ${(r.stderr || r.stdout).trim()}`);
  }
}
