import fs from 'node:fs/promises';
import path from 'node:path';
import { auditPoc, DEFAULT_POC_BIN } from '../../src/service/poc-audit.js';
import {
  exists,
  PLUGIN_DATA_DIRS,
  PLUGIN_KEY,
  POC_LABEL_PREFIX,
  readJson,
  real,
  SWIFTBAR_DOMAIN,
  type RetireDeps,
  type RetireState,
} from './deps.js';

export interface PocInventory {
  pocBin: string | null;
  mapsRoot: string;
  pocHome: string | null;
  plists: { label: string; file: string }[];
  loaded: string[];
  swiftbar: { dir: string | null; fridayFiles: string[]; otherFiles: string[] };
  unsetSwiftbarDir: boolean;
  plugin: { installed: boolean; marketplaceOnlyFriday: boolean; otherMikeMapsPlugins: string[]; dataDirs: string[] };
  clones: string[];
  worktrees: { clone: string; path: string }[];
  liveLocks: { file: string; pid: number }[];
  shortcutTokenFile: boolean;
}

export const POC_CLI_PATTERN = 'plugins/friday/dist/src/cli.js';

function mapsRootOf(pocBin: string): string {
  return path.dirname(path.dirname(path.dirname(path.dirname(pocBin))));
}

export function claudeDir(home: string): string {
  return path.join(home, '.claude');
}

export function marketplaceFile(mapsRoot: string): string {
  return path.join(mapsRoot, '.claude-plugin', 'marketplace.json');
}

export async function marketplaceListsFriday(mapsRoot: string): Promise<'only' | 'other' | 'absent'> {
  const file = marketplaceFile(mapsRoot);
  if (!(await exists(file))) return 'absent';
  const body = (await readJson(file)) as { plugins?: { name?: unknown }[] };
  const names = (body.plugins ?? []).map((p) => p.name);
  return names.length > 0 && names.every((n) => n === 'friday') ? 'only' : 'other';
}

export async function isFridayFile(file: string, mapsRoot: string): Promise<boolean> {
  const target = await real(file);
  const stat = await fs.stat(target).catch(() => null);
  if (stat === null || !stat.isFile()) return false;
  if (target.startsWith(`${path.join(await real(mapsRoot), 'plugins', 'friday')}${path.sep}`)) return true;
  const text = await fs.readFile(target, 'utf8').catch(() => '');
  return text.includes('friday inbox');
}

export async function swiftbarDir(d: RetireDeps): Promise<string | null> {
  const r = await d.run('defaults', ['read', SWIFTBAR_DOMAIN, 'PluginDirectory']);
  if (r.code !== 0) return null;
  const raw = r.stdout.trim();
  if (raw === '') return null;
  return path.resolve(raw === '~' || raw.startsWith('~/') ? path.join(d.home, raw.slice(1)) : raw);
}

async function pocHomeOf(d: RetireDeps, plists: { file: string }[]): Promise<string | null> {
  let candidate = path.join(d.home, '.friday');
  const first = plists[0];
  if (first !== undefined) {
    const r = await d.run('plutil', ['-convert', 'json', '-o', '-', first.file]);
    if (r.code === 0) {
      try {
        const env = (JSON.parse(r.stdout) as { EnvironmentVariables?: Record<string, unknown> }).EnvironmentVariables;
        const value = env?.['FRIDAY_HOME'];
        if (typeof value === 'string' && path.isAbsolute(value)) candidate = value;
      } catch {
        candidate = path.join(d.home, '.friday');
      }
    }
  }
  return (await exists(candidate)) ? candidate : null;
}

function labelsFromList(stdout: string): string[] {
  const labels: string[] = [];
  for (const line of stdout.split('\n')) {
    const label = line.trim().split(/\s+/)[2];
    if (label !== undefined && label.startsWith(POC_LABEL_PREFIX)) labels.push(label);
  }
  return labels;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function inventoryPoc(d: RetireDeps, state: RetireState | null): Promise<PocInventory> {
  const audit = await auditPoc(d.service());
  const pocBinReal = audit.pocBin === null ? null : await real(audit.pocBin);
  const mapsRoot =
    pocBinReal !== null
      ? mapsRootOf(pocBinReal)
      : (state?.mapsRoot ?? mapsRootOf(DEFAULT_POC_BIN.replace(/^~/, d.home)));

  const agents = path.join(d.home, 'Library', 'LaunchAgents');
  const names = await fs.readdir(agents).catch(() => [] as string[]);
  const plists = names
    .filter((n) => n.startsWith(POC_LABEL_PREFIX) && n.endsWith('.plist'))
    .sort()
    .map((n) => ({ label: path.basename(n, '.plist'), file: path.join(agents, n) }));

  const list = await d.run('/bin/launchctl', ['list']);
  const loaded = list.code === 0 ? labelsFromList(list.stdout) : [];

  const pocHome = await pocHomeOf(d, plists);

  const dir = await swiftbarDir(d);
  const fridayFiles: string[] = [];
  const otherFiles: string[] = [];
  if (dir !== null) {
    for (const name of (await fs.readdir(dir).catch(() => [] as string[])).sort()) {
      const file = path.join(dir, name);
      if (await isFridayFile(file, mapsRoot)) fridayFiles.push(file);
      else otherFiles.push(file);
    }
  }

  const installedFile = path.join(claudeDir(d.home), 'plugins', 'installed_plugins.json');
  let installed = false;
  const otherMikeMapsPlugins: string[] = [];
  if (await exists(installedFile)) {
    const body = (await readJson(installedFile)) as { plugins?: Record<string, unknown> } & Record<string, unknown>;
    installed = PLUGIN_KEY in (body.plugins ?? {}) || PLUGIN_KEY in body;
    for (const key of new Set([...Object.keys(body.plugins ?? {}), ...Object.keys(body)])) {
      if (key.endsWith('@mike-maps') && key !== PLUGIN_KEY) otherMikeMapsPlugins.push(key);
    }
  }
  const market = await marketplaceListsFriday(mapsRoot);
  const dataDirs: string[] = [];
  for (const name of PLUGIN_DATA_DIRS) {
    const p = path.join(claudeDir(d.home), 'plugins', 'data', name);
    if (await exists(p)) dataDirs.push(p);
  }

  const clones: string[] = [];
  const worktrees: { clone: string; path: string }[] = [];
  if (pocHome !== null) {
    const homeReal = await real(pocHome);
    try {
      const config = (await readJson(path.join(pocHome, 'config.json'))) as { projects?: { clone?: unknown }[] };
      for (const p of config.projects ?? []) {
        if (typeof p.clone === 'string') clones.push(p.clone.replace(/^~/, d.home));
      }
    } catch {
      clones.length = 0;
    }
    for (const clone of clones) {
      const r = await d.run('git', ['-C', clone, 'worktree', 'list', '--porcelain']);
      if (r.code !== 0) continue;
      for (const line of r.stdout.split('\n')) {
        if (!line.startsWith('worktree ')) continue;
        const wt = line.slice('worktree '.length);
        if ((await real(wt)).startsWith(`${homeReal}${path.sep}`)) worktrees.push({ clone, path: wt });
      }
    }
  }

  const liveLocks: { file: string; pid: number }[] = [];
  if (pocHome !== null) {
    const locks = path.join(pocHome, 'locks');
    for (const name of (await fs.readdir(locks).catch(() => [] as string[])).filter((n) => n.endsWith('.lock'))) {
      const pid = Number((await fs.readFile(path.join(locks, name), 'utf8').catch(() => '')).trim());
      if (Number.isInteger(pid) && pid > 0 && pidAlive(pid)) liveLocks.push({ file: path.join(locks, name), pid });
    }
  }
  const pg = await d.run('pgrep', ['-f', POC_CLI_PATTERN]);
  if (pg.code === 0) {
    for (const raw of pg.stdout.split('\n')) {
      const pid = Number(raw.trim());
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) liveLocks.push({ file: '(pgrep)', pid });
    }
  }

  return {
    pocBin: audit.pocBin,
    mapsRoot,
    pocHome,
    plists,
    loaded,
    swiftbar: { dir, fridayFiles, otherFiles },
    unsetSwiftbarDir:
      dir !== null &&
      pocHome !== null &&
      otherFiles.length === 0 &&
      (await real(dir)) === (await real(path.join(pocHome, 'swiftbar'))),
    plugin: {
      installed,
      marketplaceOnlyFriday: market !== 'other' && otherMikeMapsPlugins.length === 0,
      otherMikeMapsPlugins,
      dataDirs,
    },
    clones,
    worktrees,
    liveLocks,
    shortcutTokenFile: pocHome !== null && (await exists(path.join(pocHome, 'shortcut-token'))),
  };
}
