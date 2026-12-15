import fs from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from '../../src/atomic-write.js';
import { EngineUnreachableError } from '../../src/api/client.js';
import { appSupportDir, ensureDir } from '../../src/paths.js';
import { LAUNCHER_MARKER } from '../../src/service/launcher.js';
import { readInstallRecord } from '../../src/service/install.js';
import { auditPoc } from '../../src/service/poc-audit.js';
import { bartlebyAudit } from './retire-bartleby.js';
import {
  exists,
  loadState,
  PLUGIN_DATA_DIRS,
  PLUGIN_KEY,
  POC_LABEL_PREFIX,
  readJson,
  retirementDir,
  stampOf,
  type RetireDeps,
  type RetireState,
} from './deps.js';
import { claudeDir, isFridayFile, marketplaceListsFriday, swiftbarDir } from './inventory.js';

export interface RetirementCheck {
  id: string;
  pass: boolean;
  why: string;
}

const ok = (id: string, why = 'ok'): RetirementCheck => ({ id, pass: true, why });
const bad = (id: string, why: string): RetirementCheck => ({ id, pass: false, why });

async function guarded(id: string, fn: () => Promise<RetirementCheck>): Promise<RetirementCheck> {
  try {
    return await fn();
  } catch (e) {
    return bad(id, `the check could not run: ${e instanceof Error ? e.message : String(e)}`);
  }
}

async function launchdPlists(d: RetireDeps): Promise<RetirementCheck> {
  const dir = path.join(d.home, 'Library', 'LaunchAgents');
  const left = (await fs.readdir(dir).catch(() => [] as string[])).filter(
    (n) => n.startsWith(POC_LABEL_PREFIX) && n.endsWith('.plist'),
  );
  return left.length === 0 ? ok('launchd-plists') : bad('launchd-plists', `still present: ${left.join(', ')}`);
}

async function launchdLoaded(d: RetireDeps): Promise<RetirementCheck> {
  const r = await d.run('/bin/launchctl', ['list']);
  if (r.code !== 0) return bad('launchd-loaded', `launchctl list exited ${r.code}`);
  const left = r.stdout
    .split('\n')
    .map((l) => l.trim().split(/\s+/)[2])
    .filter((l): l is string => l !== undefined && l.startsWith(POC_LABEL_PREFIX));
  return left.length === 0 ? ok('launchd-loaded') : bad('launchd-loaded', `still loaded: ${left.join(', ')}`);
}

async function swiftbar(d: RetireDeps, mapsRoot: string): Promise<RetirementCheck> {
  const dir = await swiftbarDir(d);
  if (dir === null) return ok('swiftbar', 'PluginDirectory is not set');
  if (!(await exists(dir))) return bad('swiftbar', `PluginDirectory names ${dir}, which no longer exists`);
  const found: string[] = [];
  for (const name of await fs.readdir(dir).catch(() => [] as string[])) {
    const file = path.join(dir, name);
    if (await isFridayFile(file, mapsRoot)) found.push(file);
  }
  return found.length === 0 ? ok('swiftbar') : bad('swiftbar', `Friday plugin files remain: ${found.join(', ')}`);
}

async function readSettings(file: string): Promise<Record<string, unknown> | null> {
  if (!(await exists(file))) return null;
  return (await readJson(file)) as Record<string, unknown>;
}

async function claudePlugin(d: RetireDeps): Promise<RetirementCheck> {
  const problems: string[] = [];
  const installedFile = path.join(claudeDir(d.home), 'plugins', 'installed_plugins.json');
  if (await exists(installedFile)) {
    const body = (await readJson(installedFile)) as { plugins?: Record<string, unknown> } & Record<string, unknown>;
    if (PLUGIN_KEY in (body.plugins ?? {}) || PLUGIN_KEY in body) problems.push(`${PLUGIN_KEY} is still installed`);
  }
  const settings = await readSettings(path.join(claudeDir(d.home), 'settings.json'));
  const enabled = (settings?.['enabledPlugins'] ?? {}) as Record<string, unknown>;
  if (PLUGIN_KEY in enabled) problems.push(`settings.json still lists ${PLUGIN_KEY}`);
  const markets = (settings?.['extraKnownMarketplaces'] ?? {}) as Record<string, unknown>;
  if ('mike-maps' in markets) problems.push('settings.json still lists the mike-maps marketplace');
  for (const name of PLUGIN_DATA_DIRS) {
    const p = path.join(claudeDir(d.home), 'plugins', 'data', name);
    if (await exists(p)) problems.push(`${p} remains`);
  }
  return problems.length === 0 ? ok('claude-plugin') : bad('claude-plugin', problems.join('; '));
}

async function noGlobalGuard(d: RetireDeps): Promise<RetirementCheck> {
  const problems: string[] = [];
  for (const name of ['settings.json', 'settings.local.json']) {
    const file = path.join(claudeDir(d.home), name);
    const body = await readSettings(file);
    if (body === null) continue;
    const hooks = JSON.stringify(body['hooks'] ?? {});
    if (hooks.includes('merge-guard') || hooks.includes('plugins/friday')) problems.push(`${file} has a POC hook`);
  }
  return problems.length === 0 ? ok('no-global-guard') : bad('no-global-guard', problems.join('; '));
}

async function command(d: RetireDeps): Promise<RetirementCheck> {
  const file = path.join(d.home, '.local', 'bin', 'friday');
  const stat = await fs.lstat(file).catch(() => null);
  if (stat === null) return bad('command', `${file} does not exist`);
  if (!stat.isFile()) return bad('command', `${file} is not the v1 launcher file`);
  const text = await fs.readFile(file, 'utf8');
  const problems: string[] = [];
  if (text.split('\n')[1] !== LAUNCHER_MARKER) problems.push('it is not the v1 launcher');
  if (/^POC=/m.test(text)) problems.push('it still has a POC= line');
  if (text.includes('plugins/friday')) problems.push('it names plugins/friday');
  const record = readInstallRecord();
  if (record === null) problems.push('there is no install record');
  else if (record.poc_bin !== null) problems.push(`the install record still has poc_bin ${record.poc_bin}`);
  return problems.length === 0 ? ok('command') : bad('command', problems.join('; '));
}

async function pocAudit(d: RetireDeps): Promise<RetirementCheck> {
  const audit = await auditPoc(d.service());
  return audit.pocBin === null && audit.entries.length === 0
    ? ok('poc-audit')
    : bad(
        'poc-audit',
        `the audit still finds the POC at ${audit.pocBin ?? 'unknown'} (${audit.entries.length} entries)`,
      );
}

async function pocHome(state: RetireState | null, archiveRoot: string): Promise<RetirementCheck> {
  if (state === null) return bad('poc-home', 'there is no retirement state; run the mac step first');
  const problems: string[] = [];
  if (await exists(state.pocHome)) problems.push(`${state.pocHome} still exists`);
  const archive = path.join(archiveRoot, state.stamp);
  if (!(await exists(path.join(archive, 'state.db')))) problems.push(`${archive} has no state.db`);
  if (await exists(path.join(archive, 'shortcut-token'))) problems.push('the archive holds a shortcut-token');
  return problems.length === 0 ? ok('poc-home') : bad('poc-home', problems.join('; '));
}

async function pocWorktrees(d: RetireDeps, state: RetireState | null): Promise<RetirementCheck> {
  if (state === null) return bad('poc-worktrees', 'there is no retirement state; run the mac step first');
  const left: string[] = [];
  for (const clone of state.clones) {
    if (!(await exists(clone))) continue;
    const r = await d.run('git', ['-C', clone, 'worktree', 'list', '--porcelain']);
    if (r.code !== 0) return bad('poc-worktrees', `git worktree list in ${clone} exited ${r.code}`);
    for (const line of r.stdout.split('\n')) {
      if (line.startsWith('worktree ') && line.slice('worktree '.length).startsWith(`${state.pocHome}${path.sep}`)) {
        left.push(line.slice('worktree '.length));
      }
    }
  }
  return left.length === 0 ? ok('poc-worktrees') : bad('poc-worktrees', `still listed: ${left.join(', ')}`);
}

async function mapsTree(d: RetireDeps, state: RetireState | null): Promise<RetirementCheck> {
  if (state === null) return bad('maps-tree', 'there is no retirement state; run the mac step first');
  const root = state.mapsRoot;
  const problems: string[] = [];
  const tree = await d.run('git', ['-C', root, 'ls-tree', '-d', 'origin/main', '--', 'plugins/friday']);
  if (tree.code !== 0) problems.push(`git ls-tree exited ${tree.code}`);
  else if (tree.stdout.trim() !== '') problems.push('origin/main still has plugins/friday');
  if (await exists(path.join(root, 'plugins', 'friday'))) problems.push('the working tree still has plugins/friday');
  const pkgFile = path.join(root, 'package.json');
  if (await exists(pkgFile)) {
    const scripts = ((await readJson(pkgFile)) as { scripts?: Record<string, unknown> }).scripts ?? {};
    for (const key of ['build:friday', 'test:friday']) if (key in scripts) problems.push(`package.json has ${key}`);
  }
  if ((await marketplaceListsFriday(root)) !== 'absent') {
    const text = await fs.readFile(path.join(root, '.claude-plugin', 'marketplace.json'), 'utf8');
    if (/"friday"/.test(text)) problems.push('a marketplace file still lists friday');
  }
  return problems.length === 0 ? ok('maps-tree') : bad('maps-tree', problems.join('; '));
}

async function engine(d: RetireDeps): Promise<RetirementCheck> {
  try {
    await d.call('engine.status', {}, { timeoutMs: 2_000 });
    return ok('engine');
  } catch (e) {
    if (e instanceof EngineUnreachableError) return bad('engine', 'the v1 engine is not answering');
    throw e;
  }
}

export async function checkRetired(d: RetireDeps, opts: { bartleby: boolean }): Promise<RetirementCheck[]> {
  const state = await loadState();
  const mapsRoot = state?.mapsRoot ?? '';
  const archiveRoot = path.join(appSupportDir(), 'poc-archive');
  const results: RetirementCheck[] = [
    await guarded('launchd-plists', () => launchdPlists(d)),
    await guarded('launchd-loaded', () => launchdLoaded(d)),
    await guarded('swiftbar', () => swiftbar(d, mapsRoot)),
    await guarded('claude-plugin', () => claudePlugin(d)),
    await guarded('no-global-guard', () => noGlobalGuard(d)),
    await guarded('command', () => command(d)),
    await guarded('poc-audit', () => pocAudit(d)),
    await guarded('poc-home', () => pocHome(state, archiveRoot)),
    await guarded('poc-worktrees', () => pocWorktrees(d, state)),
    await guarded('maps-tree', () => mapsTree(d, state)),
    opts.bartleby
      ? await guarded('bartleby', async () => {
          const a = await bartlebyAudit(d);
          return a.pass ? ok('bartleby') : bad('bartleby', a.why);
        })
      : bad('bartleby', 'not checked'),
    await guarded('engine', () => engine(d)),
  ];
  ensureDir(retirementDir());
  await writeFileAtomic(
    path.join(retirementDir(), `check-${stampOf(d.now())}.json`),
    `${JSON.stringify(results, null, 2)}\n`,
    0o600,
  );
  return results;
}
