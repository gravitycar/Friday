import fs from 'node:fs/promises';
import path from 'node:path';
import type { EngineSettingChange, EngineSettings } from '../api/contract.js';
import { writeFileAtomic } from '../atomic-write.js';
import { EngineSettingsError, UnknownRepoError } from '../jobs/errors.js';
import { appSupportDir, engineSettingsPath, ensureDir, expandHome } from '../paths.js';

export interface RepoConfig {
  project: string;
  default_branch: string;
  test_only: boolean;
}

export interface EngineSettingsFile {
  version: 1;
  run_limits: { mac: number };
  checkout_path: string;
  repos: RepoConfig[];
  bartleby: { ssh_host: string };
}

export const DEFAULT_ENGINE_SETTINGS: EngineSettingsFile = {
  version: 1,
  run_limits: { mac: 2 },
  checkout_path: '~/projects/Friday',
  repos: [
    { project: 'metarouter/ion', default_branch: 'master', test_only: false },
    { project: 'metarouter/roost', default_branch: 'master', test_only: false },
    { project: 'mike.andersen/friday-tests', default_branch: 'main', test_only: true },
  ],
  bartleby: { ssh_host: 'bartleby.local' },
};

const SSH_HOST_RE = /^[A-Za-z0-9._-]+$/;
const PROJECT_RE = /^[\w.-]+(\/[\w.-]+)+$/;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function requireKeys(obj: Record<string, unknown>, keys: readonly string[], pointer: string): void {
  for (const k of Object.keys(obj)) {
    if (!keys.includes(k))
      throw new EngineSettingsError(`${pointer}/${k}`, `Unknown setting "${k}" in the engine settings file.`);
  }
  for (const k of keys) {
    if (!(k in obj)) throw new EngineSettingsError(`${pointer}/${k}`, `The engine settings file is missing "${k}".`);
  }
}

function checkRunLimit(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 16) {
    throw new EngineSettingsError('/run_limits/mac', 'The Mac run limit must be a whole number from 1 to 16.');
  }
  return value;
}

export function parseEngineSettings(text: string): EngineSettingsFile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new EngineSettingsError('', `The engine settings file is not valid JSON: ${(err as Error).message}`);
  }
  if (!isObject(raw)) throw new EngineSettingsError('', 'The engine settings file must hold one JSON object.');
  const baseKeys = ['version', 'run_limits', 'checkout_path', 'repos'];
  requireKeys(raw, 'bartleby' in raw ? [...baseKeys, 'bartleby'] : baseKeys, '');
  if (raw.version !== 1) throw new EngineSettingsError('/version', 'The engine settings file version must be 1.');
  if (!isObject(raw.run_limits)) throw new EngineSettingsError('/run_limits', 'run_limits must be an object.');
  requireKeys(raw.run_limits, ['mac'], '/run_limits');
  const mac = checkRunLimit(raw.run_limits.mac);
  if (typeof raw.checkout_path !== 'string' || raw.checkout_path === '') {
    throw new EngineSettingsError('/checkout_path', 'checkout_path must be a non-empty path.');
  }
  if (!Array.isArray(raw.repos) || raw.repos.length === 0) {
    throw new EngineSettingsError('/repos', 'repos must list at least one repo.');
  }
  const seen = new Set<string>();
  const repos: RepoConfig[] = raw.repos.map((r: unknown, i: number) => {
    const at = `/repos/${i}`;
    if (!isObject(r)) throw new EngineSettingsError(at, 'Each repo must be an object.');
    requireKeys(r, ['project', 'default_branch', 'test_only'], at);
    if (typeof r.project !== 'string' || !PROJECT_RE.test(r.project)) {
      throw new EngineSettingsError(`${at}/project`, 'project must look like group/name.');
    }
    if (seen.has(r.project)) throw new EngineSettingsError(`${at}/project`, `The repo "${r.project}" is listed twice.`);
    seen.add(r.project);
    if (typeof r.default_branch !== 'string' || r.default_branch === '' || /\s/.test(r.default_branch)) {
      throw new EngineSettingsError(`${at}/default_branch`, 'default_branch must be a branch name with no spaces.');
    }
    if (typeof r.test_only !== 'boolean') {
      throw new EngineSettingsError(`${at}/test_only`, 'test_only must be true or false.');
    }
    return { project: r.project, default_branch: r.default_branch, test_only: r.test_only };
  });
  let sshHost = DEFAULT_ENGINE_SETTINGS.bartleby.ssh_host;
  if ('bartleby' in raw) {
    if (!isObject(raw.bartleby)) throw new EngineSettingsError('/bartleby', 'bartleby must be an object.');
    requireKeys(raw.bartleby, ['ssh_host'], '/bartleby');
    const host = raw.bartleby.ssh_host;
    if (typeof host !== 'string' || !SSH_HOST_RE.test(host)) {
      throw new EngineSettingsError('/bartleby/ssh_host', 'ssh_host must be a host name with no spaces or symbols.');
    }
    sshHost = host;
  }
  return { version: 1, run_limits: { mac }, checkout_path: raw.checkout_path, repos, bartleby: { ssh_host: sshHost } };
}

export async function loadEngineSettings(file: string = engineSettingsPath()): Promise<EngineSettingsFile> {
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return structuredClone(DEFAULT_ENGINE_SETTINGS);
    throw err;
  }
  return parseEngineSettings(text);
}

export function resolvedCheckout(s: EngineSettingsFile): string {
  return path.resolve(expandHome(s.checkout_path));
}

export function toEngineSettingsView(s: EngineSettingsFile): EngineSettings {
  return {
    run_limits: { mac: s.run_limits.mac },
    checkout_path: resolvedCheckout(s),
    repos: s.repos.map((r) => ({ ...r })),
  };
}

export async function checkCheckoutPath(p: string): Promise<string | null> {
  const expanded = expandHome(p);
  if (!path.isAbsolute(expanded)) return 'The checkout path must be an absolute path.';
  try {
    if (!(await fs.stat(expanded)).isDirectory()) return 'The checkout path is not a folder.';
  } catch {
    return 'The checkout path does not exist.';
  }
  try {
    if (!(await fs.stat(path.join(expanded, 'jobs'))).isDirectory()) throw new Error('not a directory');
  } catch {
    return 'That folder has no jobs folder, so it is not a Friday checkout.';
  }
  return null;
}

export async function updateEngineSetting(
  change: EngineSettingChange,
  file: string = engineSettingsPath(),
): Promise<EngineSettingsFile> {
  const current = await loadEngineSettings(file);
  const next = structuredClone(current);
  if (change.field === 'run_limit_mac') {
    next.run_limits.mac = checkRunLimit(change.value);
  } else {
    const reason = await checkCheckoutPath(change.value);
    if (reason !== null) throw new EngineSettingsError('/checkout_path', reason);
    next.checkout_path = change.value;
  }
  ensureDir(appSupportDir());
  const { bartleby, ...rest } = next;
  const written = bartleby.ssh_host === DEFAULT_ENGINE_SETTINGS.bartleby.ssh_host ? rest : next;
  await writeFileAtomic(file, `${JSON.stringify(written, null, 2)}\n`, 0o600);
  return next;
}

export function repoFor(s: EngineSettingsFile, project: string): RepoConfig {
  const repo = s.repos.find((r) => r.project === project);
  if (!repo) throw new UnknownRepoError(project);
  return repo;
}
