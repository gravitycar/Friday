import { pathToFileURL } from 'node:url';
import { checkRetired } from './check.js';
import { defaultRetireDeps, loadState, type RetireDeps } from './deps.js';
import { finishRetirement } from './finish.js';
import { inventoryPoc } from './inventory.js';
import { assertAcceptanceReady } from './readiness.js';
import { retireBartleby } from './retire-bartleby.js';
import { describePlan, retireMac } from './retire-mac.js';

class UsageError extends Error {}

const FLAGS: Record<string, readonly string[]> = {
  plan: [],
  mac: ['--yes', '--drop-shortcut-token'],
  bartleby: ['--yes'],
  finish: ['--yes'],
  check: ['--no-bartleby'],
};

export const USAGE = `Usage: npm run retire-poc -- <command>
  plan                                   show what would be retired; changes nothing
  mac [--yes] [--drop-shortcut-token]    retire the POC on this Mac
  bartleby [--yes]                       retire the POC leftovers on Bartleby
  finish [--yes]                         after the MAPS change is merged: reinstall the command, then check
  check [--no-bartleby]                  prove each removal`;

export async function run(argv: readonly string[], d: RetireDeps): Promise<number> {
  const [command, ...flags] = argv;
  const allowed = command === undefined ? undefined : FLAGS[command];
  if (command === undefined || allowed === undefined) throw new UsageError(USAGE);
  for (const f of flags) if (!allowed.includes(f)) throw new UsageError(`Unknown option ${f}.\n${USAGE}`);
  const has = (f: string): boolean => flags.includes(f);

  if (command === 'plan') {
    const ready = await assertAcceptanceReady();
    d.out(`Acceptance session ${ready.stamp} is ready (${ready.report}).`);
    const inv = await inventoryPoc(d, await loadState());
    describePlan(inv).forEach((line, i) => d.out(`  ${i + 1}. ${line}`));
    return 0;
  }
  if (command === 'mac') {
    await retireMac(d, { yes: has('--yes'), dropShortcutToken: has('--drop-shortcut-token') });
    return 0;
  }
  if (command === 'bartleby') {
    await retireBartleby(d, { yes: has('--yes') });
    return 0;
  }
  const results =
    command === 'finish'
      ? await finishRetirement(d, { yes: has('--yes') })
      : await checkRetired(d, { bartleby: !has('--no-bartleby') });
  let failed = false;
  for (const r of results) {
    d.out(`${r.pass ? 'pass' : 'FAIL'}  ${r.id}: ${r.why}`);
    if (!r.pass) failed = true;
  }
  return failed ? 1 : 0;
}

async function main(): Promise<void> {
  const d = defaultRetireDeps((line) => process.stdout.write(`${line}\n`));
  try {
    process.exitCode = await run(process.argv.slice(2), d);
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = e instanceof UsageError ? 2 : 1;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) void main();
