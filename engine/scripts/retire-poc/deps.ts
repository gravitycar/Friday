import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { writeFileAtomic } from '../../src/atomic-write.js';
import { callEngine } from '../../src/api/client.js';
import { KeychainTokenStore, type TokenStore } from '../../src/credentials/tokens.js';
import { runCommand } from '../../src/exec.js';
import { appSupportDir, ensureDir } from '../../src/paths.js';
import { defaultServiceDeps, type ServiceDeps } from '../../src/service/install.js';
import { loadEngineSettings } from '../../src/settings/engine-settings.js';

export interface RetireDeps {
  home: string;
  uid: number;
  run: typeof runCommand;
  call: typeof callEngine;
  tokens: Pick<TokenStore, 'read'>;
  service: () => ServiceDeps;
  sshHost: () => Promise<string>;
  now: () => Date;
  out: (line: string) => void;
}

export function defaultRetireDeps(out: (line: string) => void): RetireDeps {
  return {
    home: os.homedir(),
    uid: os.userInfo().uid,
    run: runCommand,
    call: callEngine,
    tokens: new KeychainTokenStore(),
    service: () => defaultServiceDeps(out),
    sshHost: async () => (await loadEngineSettings()).bartleby.ssh_host,
    now: () => new Date(),
    out,
  };
}

export type RetireStep = 'mac' | 'bartleby' | 'finish';

export interface RetireState {
  version: 1;
  stamp: string;
  pocHome: string;
  mapsRoot: string;
  clones: string[];
  steps: Partial<Record<RetireStep, string>>;
}

export function retirementDir(): string {
  return path.join(appSupportDir(), 'retirement');
}

export const statePath = (): string => path.join(retirementDir(), 'state.json');

export function stampOf(d: Date): string {
  return d.toISOString().replace(/[-:T]/g, '').slice(0, 12);
}

export async function loadState(): Promise<RetireState | null> {
  let text: string;
  try {
    text = await fs.readFile(statePath(), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  const parsed = JSON.parse(text) as RetireState;
  if (parsed.version !== 1) throw new Error(`The retirement state at ${statePath()} has an unknown version.`);
  return parsed;
}

export async function saveState(state: RetireState): Promise<void> {
  ensureDir(retirementDir());
  await writeFileAtomic(statePath(), `${JSON.stringify(state, null, 2)}\n`, 0o600);
}

export async function real(p: string): Promise<string> {
  try {
    return await fs.realpath(p);
  } catch {
    return path.resolve(p);
  }
}

export async function exists(p: string): Promise<boolean> {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
  }
}

export async function readJson(p: string): Promise<unknown> {
  return JSON.parse(await fs.readFile(p, 'utf8')) as unknown;
}

export const POC_LABEL_PREFIX = 'com.mike.friday.';
export const SWIFTBAR_DOMAIN = 'com.ameba.SwiftBar';
export const PLUGIN_KEY = 'friday@mike-maps';
export const MARKETPLACE = 'mike-maps';
export const PLUGIN_DATA_DIRS = ['friday-mike-maps', 'friday-inline'] as const;
