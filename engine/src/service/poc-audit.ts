import fs from 'node:fs/promises';
import path from 'node:path';
import { LAUNCHER_MARKER } from './launcher.js';
import { bootout, bootstrap, serviceState } from './launchd.js';
import type { ServiceDeps } from './install.js';
import { readInstallRecord } from './record.js';

export const DEFAULT_POC_BIN = '~/projects/mike_agentic_programming_system/plugins/friday/bin/friday';
export const POC_LABEL_PREFIX = 'com.mike.friday.';

export type PocEntryKind = 'launchd' | 'agent-env' | 'swiftbar' | 'path';
export type PocEntryStatus = 'reaches-poc' | 'repoint' | 'forwarded' | 'not-built' | 'unconfirmed';
export interface PocEntry {
  kind: PocEntryKind;
  where: string;
  status: PocEntryStatus;
  detail: string;
}
export interface PocAudit {
  pocBin: string | null;
  entries: PocEntry[];
  blocking: PocEntry[];
}

const POC_BIN_SUFFIX = `${path.sep}plugins${path.sep}friday${path.sep}bin${path.sep}friday`;
const RUNNER_PATH_RE = /PATH:\s*`\$\{binDir\}:/;
const PATHS_BIN_RE = /FRIDAY_BIN = path\.join\(PLUGIN_DIR, 'bin', 'friday'\)/;
const SWIFTBAR_LOCATE_LINE = 'FRIDAY="$(cd -P "$(dirname "$SRC")/../bin" && pwd)/friday"';

async function real(p: string): Promise<string | null> {
  try {
    return await fs.realpath(p);
  } catch {
    return null;
  }
}

async function readText(p: string): Promise<string | null> {
  try {
    return await fs.readFile(p, 'utf8');
  } catch {
    return null;
  }
}

export function commandPathFor(home: string): string {
  return path.join(home, '.local', 'bin', 'friday');
}

async function findPocBin(d: ServiceDeps): Promise<string | null> {
  const command = commandPathFor(d.home);
  const target = await real(command);
  if (target !== null && target.endsWith(POC_BIN_SUFFIX)) return target;
  const text = await readText(command);
  if (text !== null && text.split('\n')[1] === LAUNCHER_MARKER) {
    const recorded = readInstallRecord()?.poc_bin ?? null;
    if (recorded !== null && (await real(recorded)) !== null) return recorded;
  }
  const fallback = DEFAULT_POC_BIN.replace(/^~/, d.home);
  return (await real(fallback)) === null ? null : fallback;
}

async function auditLaunchd(d: ServiceDeps, pocBin: string): Promise<PocEntry[]> {
  const dir = path.join(d.home, 'Library', 'LaunchAgents');
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return [];
  }
  const command = commandPathFor(d.home);
  const pocReal = await real(pocBin);
  const entries: PocEntry[] = [];
  for (const name of names.filter((n) => n.startsWith(POC_LABEL_PREFIX) && n.endsWith('.plist')).sort()) {
    const file = path.join(dir, name);
    const r = await d.run('plutil', ['-convert', 'json', '-o', '-', file]);
    let program: string | null = null;
    if (r.code === 0) {
      try {
        const args = (JSON.parse(r.stdout) as { ProgramArguments?: unknown }).ProgramArguments;
        if (Array.isArray(args) && typeof args[0] === 'string') program = args[0];
      } catch {
        program = null;
      }
    }
    if (program === null) {
      entries.push({ kind: 'launchd', where: file, status: 'unconfirmed', detail: 'The plist could not be read.' });
    } else if (program === 'friday' || program === command) {
      entries.push({
        kind: 'launchd',
        where: file,
        status: 'repoint',
        detail: `Calls ${program}; it will be pointed at ${pocBin}.`,
      });
    } else if ((await real(program)) !== null && (await real(program)) === pocReal) {
      entries.push({ kind: 'launchd', where: file, status: 'reaches-poc', detail: `Calls ${program}.` });
    } else {
      entries.push({ kind: 'launchd', where: file, status: 'unconfirmed', detail: `Calls ${program}, not the POC.` });
    }
  }
  return entries;
}

async function auditAgentEnv(pocDir: string): Promise<PocEntry[]> {
  const where = path.join(pocDir, 'dist', 'src', 'runner.js');
  const runner = await readText(where);
  const paths = await readText(path.join(pocDir, 'dist', 'src', 'paths.js'));
  if (runner === null && paths === null) {
    return [{ kind: 'agent-env', where, status: 'not-built', detail: 'The POC is not built, so it cannot run.' }];
  }
  if (runner !== null && paths !== null && RUNNER_PATH_RE.test(runner) && PATHS_BIN_RE.test(paths)) {
    return [{ kind: 'agent-env', where, status: 'reaches-poc', detail: 'POC agents get the POC bin folder first.' }];
  }
  return [{ kind: 'agent-env', where, status: 'unconfirmed', detail: 'The POC agent PATH setup was not recognized.' }];
}

async function auditSwiftbar(d: ServiceDeps, pocDir: string): Promise<PocEntry[]> {
  const r = await d.run('defaults', ['read', 'com.ameba.SwiftBar', 'PluginDirectory']);
  if (r.code !== 0) return [];
  const dir = r.stdout.trim();
  if (dir === '') return [];
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return [];
  }
  const ownPlugin = await real(path.join(pocDir, 'inbox', 'friday.1m.sh'));
  const entries: PocEntry[] = [];
  for (const name of names.sort()) {
    const file = path.join(dir, name);
    const target = await real(file);
    if (target === null) continue;
    const stat = await fs.stat(target);
    if (!stat.isFile()) continue;
    const text = await readText(target);
    if (text === null || !/friday/i.test(text)) continue;
    if (target === ownPlugin && text.includes(SWIFTBAR_LOCATE_LINE)) {
      entries.push({
        kind: 'swiftbar',
        where: file,
        status: 'reaches-poc',
        detail: 'Finds the POC from its own location.',
      });
    } else {
      entries.push({
        kind: 'swiftbar',
        where: file,
        status: 'unconfirmed',
        detail: 'A plugin mentions friday but is not the POC plugin.',
      });
    }
  }
  return entries;
}

export async function auditPoc(d: ServiceDeps): Promise<PocAudit> {
  const pocBin = await findPocBin(d);
  if (pocBin === null) return { pocBin: null, entries: [], blocking: [] };
  const pocReal = (await real(pocBin)) ?? pocBin;
  const pocDir = path.dirname(path.dirname(pocReal));
  const entries: PocEntry[] = [
    ...(await auditLaunchd(d, pocBin)),
    ...(await auditAgentEnv(pocDir)),
    ...(await auditSwiftbar(d, pocDir)),
    {
      kind: 'path',
      where: commandPathFor(d.home),
      status: 'forwarded',
      detail: 'POC commands and POC agent calls are forwarded to the POC.',
    },
  ];
  return { pocBin, entries, blocking: entries.filter((e) => e.status === 'unconfirmed') };
}

export async function repointPoc(d: ServiceDeps, a: PocAudit): Promise<void> {
  if (a.pocBin === null) return;
  for (const entry of a.entries) {
    if (entry.kind !== 'launchd' || entry.status !== 'repoint') continue;
    const r = await d.run('plutil', ['-replace', 'ProgramArguments.0', '-string', a.pocBin, entry.where]);
    if (r.code !== 0) throw new Error(`plutil could not repoint ${entry.where}: ${r.stderr.trim()}`);
    const label = path.basename(entry.where, '.plist');
    if ((await serviceState(d, label)).loaded) {
      await bootout(d, label);
      await bootstrap(d, entry.where);
    }
  }
}
