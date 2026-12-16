import path from 'node:path';
import type { Host } from '../api/contract.js';
import { AgentEnvError } from './errors.js';
import { SHORTCUT_PREFIXED_ANYWHERE_SOURCE } from '../credentials/shortcut-shape.js';

export interface AgentEnvInput {
  host: Host;
  home: string;
  user: string;
  path: string;
  tmpdir: string;
  claudeOAuthToken?: string;
  extraEnv?: Readonly<Record<string, string>>;
}

const EXTRA_ENV_NAME_RE = /^[A-Z][A-Z0-9_]*$/;
const RESERVED_ENV_NAMES = new Set(['PATH', 'HOME', 'USER', 'TMPDIR']);

const NO_EDITOR = '/usr/bin/true';

const LOGIN_TOKEN_KEY = 'CLAUDE_CODE_OAUTH_TOKEN';
export const SERVICE_TOKEN_KEY_RE = /TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE|CREDENTIAL|AUTH_SOCK/i;
export const SERVICE_TOKEN_VALUE_RE = new RegExp(`glpat-|gldt-|glrt-|${SHORTCUT_PREFIXED_ANYWHERE_SOURCE}`);

export function buildAgentEnv(i: AgentEnvInput): Record<string, string> {
  if (i.claudeOAuthToken !== undefined && i.host !== 'bartleby')
    throw new AgentEnvError('A Claude login token may only be given to a run on Bartleby.');
  const env: Record<string, string> = {
    HOME: i.home,
    USER: i.user,
    LOGNAME: i.user,
    PATH: i.path,
    TMPDIR: i.tmpdir,
    SHELL: '/bin/bash',
    LANG: 'en_US.UTF-8',
    CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    DISABLE_AUTOUPDATER: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_EDITOR: NO_EDITOR,
    GIT_SEQUENCE_EDITOR: NO_EDITOR,
    EDITOR: NO_EDITOR,
  };
  for (const [name, value] of Object.entries(i.extraEnv ?? {})) {
    if (!EXTRA_ENV_NAME_RE.test(name) || RESERVED_ENV_NAMES.has(name) || name.startsWith('CLAUDE_'))
      throw new AgentEnvError(`The agent environment may not be given ${name}.`);
    if (Object.hasOwn(env, name)) throw new AgentEnvError(`The agent environment already sets ${name}.`);
    env[name] = value;
  }
  if (i.claudeOAuthToken !== undefined) env[LOGIN_TOKEN_KEY] = i.claudeOAuthToken;
  assertNoServiceToken(env);
  return env;
}

export function assertNoServiceToken(env: Readonly<Record<string, string>>): void {
  for (const [key, value] of Object.entries(env)) {
    if (key !== LOGIN_TOKEN_KEY && SERVICE_TOKEN_KEY_RE.test(key))
      throw new AgentEnvError(`The agent environment may not carry ${key}.`);
    if (SERVICE_TOKEN_VALUE_RE.test(value)) throw new AgentEnvError(`The value of ${key} looks like a service token.`);
  }
}

export function buildMacPath(claudeDir: string, extraDirs: readonly string[], safePath: string): string {
  for (const dir of extraDirs) {
    if (!path.isAbsolute(dir) || dir.includes(':'))
      throw new AgentEnvError(`The PATH folder ${JSON.stringify(dir)} must be an absolute path without a colon.`);
  }
  return [claudeDir, ...extraDirs, safePath].join(':');
}

export const MAC_SAFE_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';

export function macAgentPath(claudeBin: string): string {
  return buildMacPath(path.dirname(claudeBin), [], MAC_SAFE_PATH);
}
