import type { Host } from '../api/contract.js';
import { AgentEnvError } from './errors.js';

export interface AgentEnvInput {
  host: Host;
  home: string;
  user: string;
  path: string;
  tmpdir: string;
  claudeOAuthToken?: string;
}

const LOGIN_TOKEN_KEY = 'CLAUDE_CODE_OAUTH_TOKEN';
const TOKEN_KEY_RE = /TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE|CREDENTIAL|AUTH_SOCK/i;
const TOKEN_VALUE_RE = /glpat-|gldt-|glrt-/;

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
  };
  if (i.claudeOAuthToken !== undefined) env[LOGIN_TOKEN_KEY] = i.claudeOAuthToken;
  assertNoServiceToken(env);
  return env;
}

export function assertNoServiceToken(env: Readonly<Record<string, string>>): void {
  for (const [key, value] of Object.entries(env)) {
    if (key !== LOGIN_TOKEN_KEY && TOKEN_KEY_RE.test(key))
      throw new AgentEnvError(`The agent environment may not carry ${key}.`);
    if (TOKEN_VALUE_RE.test(value)) throw new AgentEnvError(`The value of ${key} looks like a GitLab token.`);
  }
}
