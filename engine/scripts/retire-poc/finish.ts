import fs from 'node:fs/promises';
import path from 'node:path';
import { installService } from '../../src/service/install.js';
import { loadState, saveState, type RetireDeps } from './deps.js';
import { checkRetired, type RetirementCheck } from './check.js';
import { RetireRefusedError } from './retire-mac.js';

const POC_DIR = 'plugins/friday';

async function git(d: RetireDeps, root: string, args: string[]): Promise<string> {
  const r = await d.run('git', ['-C', root, ...args]);
  if (r.code !== 0) throw new Error(`git ${args.join(' ')} exited ${r.code}: ${r.stderr.trim()}`);
  return r.stdout;
}

export async function cleanMapsCheckout(d: RetireDeps, mapsRoot: string, opts: { yes: boolean }): Promise<string[]> {
  if ((await git(d, mapsRoot, ['ls-files', '--', POC_DIR])).trim() !== '') {
    throw new RetireRefusedError(`Check out and pull main in ${mapsRoot}.`);
  }
  const entries = (await git(d, mapsRoot, ['status', '--porcelain', '--ignored', '--', POC_DIR]))
    .split('\n')
    .filter((l) => l !== '');
  for (const line of entries) {
    if (!line.startsWith('!! ') && !line.startsWith('?? ')) {
      throw new RetireRefusedError(`${mapsRoot} has a change under ${POC_DIR}: ${line}. Resolve it first.`);
    }
  }
  const target = path.join(mapsRoot, 'plugins', 'friday');
  const stat = await fs.lstat(target).catch(() => null);
  if (stat === null) return [];
  if (!stat.isDirectory()) throw new RetireRefusedError(`${target} is not a plain folder; refusing.`);
  entries.forEach((l) => d.out(`  ${l}`));
  if (opts.yes) await fs.rm(target, { recursive: true, force: true });
  return entries;
}

export async function finishRetirement(d: RetireDeps, opts: { yes: boolean }): Promise<RetirementCheck[]> {
  const state = await loadState();
  if (state?.steps.mac === undefined) throw new RetireRefusedError('Run the mac step first.');
  const mapsRoot = state.mapsRoot;
  await git(d, mapsRoot, ['fetch', 'origin']);
  if ((await git(d, mapsRoot, ['ls-tree', '-d', 'origin/main', '--', POC_DIR])).trim() !== '') {
    throw new RetireRefusedError('The MAPS change is not merged yet.');
  }
  const removed = await cleanMapsCheckout(d, mapsRoot, opts);
  if (!opts.yes) {
    d.out(
      `Would remove ${removed.length} leftover entries under ${path.join(mapsRoot, POC_DIR)} and reinstall the friday command.`,
    );
    d.out('Nothing was changed. Run again with --yes to do this.');
    return [];
  }
  const result = await installService(d.service());
  d.out(`Reinstalled the friday command at ${result.record.command}.`);
  state.steps.finish = d.now().toISOString();
  await saveState(state);
  return checkRetired(d, { bartleby: state.steps.bartleby !== undefined });
}
