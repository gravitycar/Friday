import fs from 'node:fs/promises';
import path from 'node:path';
import { EngineUnreachableError } from '../../src/api/client.js';
import { readInstallRecord } from '../../src/service/install.js';
import { bootout } from '../../src/service/launchd.js';
import { appSupportDir, ensureDir } from '../../src/paths.js';
import {
  exists,
  loadState,
  MARKETPLACE,
  PLUGIN_KEY,
  real,
  saveState,
  stampOf,
  SWIFTBAR_DOMAIN,
  type RetireDeps,
  type RetireState,
} from './deps.js';
import { inventoryPoc, type PocInventory } from './inventory.js';
import { assertAcceptanceReady } from './readiness.js';

export class RetireRefusedError extends Error {}

const ALREADY_GONE = /not installed|not found|no such|does not exist|unknown marketplace/i;
const ENGINE_TIMEOUT_MS = 2_000;

export function describePlan(inv: PocInventory): string[] {
  const lines: string[] = [];
  lines.push(
    `Unload and delete ${inv.plists.length} POC launchd job(s): ${[...new Set([...inv.plists.map((p) => p.label), ...inv.loaded])].join(', ') || 'none'}`,
  );
  lines.push(
    inv.swiftbar.fridayFiles.length === 0
      ? 'SwiftBar: no Friday plugin file found'
      : `Delete the SwiftBar plugin ${inv.swiftbar.fridayFiles.join(', ')}${
          inv.swiftbar.otherFiles.length === 0 &&
          inv.pocHome !== null &&
          inv.swiftbar.dir === path.join(inv.pocHome, 'swiftbar')
            ? ', unset SwiftBar PluginDirectory and quit SwiftBar'
            : ''
        }`,
  );
  lines.push(
    inv.plugin.installed
      ? `Uninstall the Claude plugin ${PLUGIN_KEY}${inv.plugin.marketplaceOnlyFriday ? ` and remove the ${MARKETPLACE} marketplace` : ''}`
      : `Claude plugin ${PLUGIN_KEY} is not installed${inv.plugin.marketplaceOnlyFriday ? `; remove the ${MARKETPLACE} marketplace if present` : ''}`,
  );
  if (inv.plugin.otherMikeMapsPlugins.length > 0) {
    lines.push(`Keep the ${MARKETPLACE} marketplace: it also provides ${inv.plugin.otherMikeMapsPlugins.join(', ')}`);
  }
  if (inv.plugin.dataDirs.length > 0) lines.push(`Delete plugin data: ${inv.plugin.dataDirs.join(', ')}`);
  lines.push(
    `Remove ${inv.worktrees.length} POC worktree(s): ${inv.worktrees.map((w) => w.path).join(', ') || 'none'}`,
  );
  lines.push(
    inv.pocHome === null
      ? 'No POC state folder found'
      : `Archive state.db, config.json and logs/ of ${inv.pocHome}, delete shortcut-token, then remove ${inv.pocHome}`,
  );
  return lines;
}

async function resumable(resolved: string, prior: RetireState | null): Promise<boolean> {
  if (prior === null || (await real(prior.pocHome)) !== resolved) return false;
  return exists(path.join(appSupportDir(), 'poc-archive', prior.stamp, 'state.db'));
}

async function checkPocHome(d: RetireDeps, inv: PocInventory, prior: RetireState | null): Promise<void> {
  if (inv.pocHome === null) return;
  const resolved = await real(inv.pocHome);
  const home = await real(d.home);
  const support = await real(appSupportDir());
  if (resolved === '/' || resolved === home || resolved === support) {
    throw new RetireRefusedError(`The POC state folder ${inv.pocHome} looks wrong; refusing to remove it.`);
  }
  if (!resolved.startsWith(`${home}${path.sep}`)) {
    throw new RetireRefusedError(`The POC state folder ${inv.pocHome} is outside your home folder; refusing.`);
  }
  if (!(await exists(path.join(inv.pocHome, 'state.db'))) && !(await resumable(resolved, prior))) {
    throw new RetireRefusedError(`${inv.pocHome} holds no state.db, so it does not look like the POC; refusing.`);
  }
}

const archiveHasDb = (stamp: string): Promise<boolean> =>
  exists(path.join(appSupportDir(), 'poc-archive', stamp, 'state.db'));

async function archiveStamp(d: RetireDeps, prior: RetireState | null, folderHasDb: boolean): Promise<string> {
  if (prior !== null && !(folderHasDb && (await archiveHasDb(prior.stamp)))) return prior.stamp;
  let when = d.now();
  let stamp = stampOf(when);
  while (await archiveHasDb(stamp)) {
    when = new Date(when.getTime() + 60_000);
    stamp = stampOf(when);
  }
  return stamp;
}

async function claude(d: RetireDeps, args: string[]): Promise<void> {
  const bin = d.service().claudeBin;
  if (bin === null) throw new RetireRefusedError('Claude Code was not found on PATH.');
  const r = await d.run(bin, args);
  if (r.code === 0) return;
  const text = `${r.stdout}\n${r.stderr}`;
  if (ALREADY_GONE.test(text)) return;
  throw new Error(`claude ${args.join(' ')} exited ${r.code}: ${text.trim().slice(0, 500)}`);
}

export async function retireMac(
  d: RetireDeps,
  opts: { yes: boolean; dropShortcutToken: boolean },
): Promise<PocInventory> {
  const ready = await assertAcceptanceReady();
  d.out(`Acceptance session ${ready.stamp} is ready.`);

  if (readInstallRecord() === null) {
    throw new RetireRefusedError('Friday v1 is not installed. Run npm run service:install first.');
  }
  try {
    await d.call('engine.status', {}, { timeoutMs: ENGINE_TIMEOUT_MS });
  } catch (e) {
    if (e instanceof EngineUnreachableError) {
      throw new RetireRefusedError('The v1 engine is not answering. Start it with friday start first.');
    }
    throw e;
  }

  const prior = await loadState();
  const inv = await inventoryPoc(d, prior);
  if (inv.liveLocks.length > 0) {
    throw new RetireRefusedError(
      `A POC run is in progress (${inv.liveLocks.map((l) => `pid ${l.pid}`).join(', ')}); wait for it to end.`,
    );
  }
  await checkPocHome(d, inv, prior);
  if (inv.shortcutTokenFile && !opts.dropShortcutToken) {
    try {
      await d.tokens.read('shortcut');
    } catch {
      throw new RetireRefusedError(
        'Store the Shortcut token in the Keychain with friday token setup shortcut, or pass --drop-shortcut-token.',
      );
    }
  }

  if (!opts.yes) {
    d.out('Plan:');
    describePlan(inv).forEach((line, i) => d.out(`  ${i + 1}. ${line}`));
    d.out('Nothing was changed. Run again with --yes to do this.');
    return inv;
  }

  const folderHasDb = inv.pocHome !== null && (await exists(path.join(inv.pocHome, 'state.db')));
  const stamp = await archiveStamp(d, prior, folderHasDb);
  const state: RetireState = {
    version: 1,
    stamp,
    pocHome: inv.pocHome ?? prior?.pocHome ?? path.join(d.home, '.friday'),
    mapsRoot: inv.mapsRoot,
    clones: inv.clones.length > 0 ? inv.clones : (prior?.clones ?? []),
    steps: prior?.steps ?? {},
  };
  await saveState(state);

  const labels = [...new Set([...inv.loaded, ...inv.plists.map((p) => p.label)])];
  for (const label of labels) await bootout(d.service(), label);
  for (const p of inv.plists) await fs.rm(p.file, { force: true });
  d.out(`Removed ${labels.length} POC launchd job(s).`);

  for (const file of inv.swiftbar.fridayFiles) await fs.rm(file, { force: true });
  if (inv.unsetSwiftbarDir) {
    const unset = await d.run('defaults', ['delete', SWIFTBAR_DOMAIN, 'PluginDirectory']);
    if (unset.code !== 0 && !ALREADY_GONE.test(`${unset.stdout}${unset.stderr}`)) {
      throw new Error(`defaults delete exited ${unset.code}: ${unset.stderr.trim()}`);
    }
    const quit = await d.run('/usr/bin/pkill', ['-x', 'SwiftBar']);
    if (quit.code !== 0 && quit.code !== 1) throw new Error(`pkill exited ${quit.code}: ${quit.stderr.trim()}`);
  }
  d.out('Removed the SwiftBar plugin.');

  if (inv.plugin.installed) await claude(d, ['plugin', 'uninstall', PLUGIN_KEY, '--scope', 'user']);
  if (inv.plugin.marketplaceOnlyFriday) await claude(d, ['plugin', 'marketplace', 'remove', MARKETPLACE]);
  for (const dir of inv.plugin.dataDirs) await fs.rm(dir, { recursive: true, force: true });
  d.out('Removed the Claude plugin.');

  for (const wt of inv.worktrees) {
    const r = await d.run('git', ['-C', wt.clone, 'worktree', 'remove', '--force', wt.path]);
    if (r.code !== 0) throw new Error(`git worktree remove ${wt.path} exited ${r.code}: ${r.stderr.trim()}`);
  }
  for (const clone of new Set(inv.worktrees.map((w) => w.clone))) {
    const r = await d.run('git', ['-C', clone, 'worktree', 'prune']);
    if (r.code !== 0) throw new Error(`git worktree prune in ${clone} exited ${r.code}: ${r.stderr.trim()}`);
  }
  d.out(`Removed ${inv.worktrees.length} POC worktree(s).`);

  if (inv.pocHome !== null) {
    const archive = path.join(appSupportDir(), 'poc-archive', stamp);
    ensureDir(path.dirname(archive));
    await fs.mkdir(archive, { recursive: true, mode: 0o700 });
    await fs.chmod(archive, 0o700);
    if (folderHasDb) {
      for (const name of ['state.db', 'state.db-wal', 'state.db-shm', 'config.json', 'logs']) {
        const src = path.join(inv.pocHome, name);
        if (await exists(src)) await fs.cp(src, path.join(archive, name), { recursive: true });
      }
    }
    await fs.rm(path.join(inv.pocHome, 'shortcut-token'), { force: true });
    await fs.rm(inv.pocHome, { recursive: true, force: true });
    d.out(`Archived the POC state in ${archive} and removed ${inv.pocHome}.`);
  }

  state.steps.mac = d.now().toISOString();
  await saveState(state);
  return inv;
}
