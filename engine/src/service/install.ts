import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileAtomic } from '../atomic-write.js';
import { callEngine, EngineUnreachableError } from '../api/client.js';
import type { EngineStatus } from '../api/generated/contract-types.js';
import { schemaPath } from '../api/schema.js';
import { runCommand, type ExecOptions, type ExecResult } from '../exec.js';
import { engineStderrLogPath, ensureDir, installRecordPath, logsDir } from '../paths.js';
import { resolveClaudeBin } from '../queue/mac-host.js';
import { LAUNCHER_MARKER, parsePocFromLauncher, renderLauncher } from './launcher.js';
import {
  bootout,
  bootstrap,
  kickstart,
  LABEL,
  LaunchctlError,
  plistPath,
  renderPlist,
  servicePath,
  serviceState,
} from './launchd.js';
import { registerMcp, unregisterMcp } from './mcp-registration.js';
import { auditPoc, commandPathFor, DEFAULT_POC_BIN, repointPoc, type PocAudit } from './poc-audit.js';
import { InstallRecordError, readInstallRecord, type InstallRecord } from './record.js';

export { InstallRecordError, LaunchctlError, readInstallRecord };
export type { InstallRecord };

export const ENGINE_START_WAIT_MS = 20_000;
const STATUS_POLL_MS = 500;
const STATUS_TIMEOUT_MS = 2_000;
const REQUIRED_NODE = { major: 22, minor: 23, patch: 2 };

export class InstallPreflightError extends Error {}
export class PocAuditError extends Error {}
export class CommandNameTakenError extends Error {}
export class NotInstalledError extends Error {}
export class EngineSilentError extends Error {}

export interface ServiceDeps {
  home: string;
  uid: number;
  nodePath: string;
  nodeVersion: string;
  repoRoot: string;
  claudeBin: string | null;
  run: (cmd: string, args: readonly string[], opts?: ExecOptions) => Promise<ExecResult>;
  call: typeof callEngine;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
  out: (line: string) => void;
}

export function defaultServiceDeps(out: (line: string) => void): ServiceDeps {
  return {
    home: os.homedir(),
    uid: os.userInfo().uid,
    nodePath: process.execPath,
    nodeVersion: process.versions.node,
    repoRoot: fileURLToPath(new URL('../../../../', import.meta.url)),
    claudeBin: resolveClaudeBin(),
    run: runCommand,
    call: callEngine,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => new Date(),
    out,
  };
}

export interface InstallResult {
  record: InstallRecord;
  audit: PocAudit;
  status: EngineStatus | null;
}

function nodeVersionOk(version: string): boolean {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (m === null) return false;
  const [major, minor, patch] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (major !== REQUIRED_NODE.major) return false;
  return minor > REQUIRED_NODE.minor || (minor === REQUIRED_NODE.minor && patch >= REQUIRED_NODE.patch);
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

function cliPathOf(repoRoot: string): string {
  return path.join(repoRoot, 'engine', 'dist', 'src', 'cli', 'main.js');
}

async function preflight(d: ServiceDeps): Promise<string> {
  const fail = (msg: string): never => {
    throw new InstallPreflightError(msg);
  };
  if (process.platform !== 'darwin') fail('The Friday service installs only on macOS.');
  if (d.uid === 0) fail('Run friday install as yourself, not as root.');
  if (!nodeVersionOk(d.nodeVersion)) fail(`Node ${d.nodeVersion} is outside the supported range >=22.23.2 <23.`);
  if (!path.isAbsolute(d.nodePath) || d.nodePath.includes(`${path.sep}shims${path.sep}`)) {
    fail(`Node at ${d.nodePath} is not a fixed binary; run the install under the pinned Node, not a shim.`);
  }
  const needed = [
    path.join(d.repoRoot, 'engine', 'dist', 'src', 'main.js'),
    path.join(d.repoRoot, 'engine', 'dist', 'src', 'mcp', 'main.js'),
    cliPathOf(d.repoRoot),
    schemaPath(),
  ];
  for (const file of needed) {
    if (!(await exists(file))) fail(`${file} is missing; build the engine first (npm run build in engine/).`);
  }
  if (d.claudeBin === null) {
    fail('Claude Code was not found on PATH; install it, then run friday install again.');
  }
  for (const value of [d.repoRoot, d.home]) {
    if (value.includes("'") || value.includes('\n')) fail(`${value} contains a quote or a newline.`);
  }
  return servicePath(d.home, d.nodePath, d.claudeBin as string);
}

async function checkCommandName(d: ServiceDeps, command: string, audit: PocAudit): Promise<void> {
  let stat;
  try {
    stat = await fs.lstat(command);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
  if (stat.isSymbolicLink()) {
    const target = await fs.realpath(command).catch(() => null);
    const poc = audit.pocBin === null ? null : await fs.realpath(audit.pocBin).catch(() => null);
    if (target !== null && poc !== null && target === poc) return;
    throw new CommandNameTakenError(`${command} is a symlink to ${target ?? 'a missing target'}, not the Friday POC.`);
  }
  if (stat.isFile()) {
    const text = await fs.readFile(command, 'utf8').catch(() => '');
    if (text.split('\n')[1] === LAUNCHER_MARKER) return;
    throw new CommandNameTakenError(`${command} is a file that friday install did not write.`);
  }
  throw new CommandNameTakenError(`${command} is not a file or a link.`);
}

async function waitForEngine(d: ServiceDeps): Promise<EngineStatus | null> {
  for (let waited = 0; waited < ENGINE_START_WAIT_MS; waited += STATUS_POLL_MS) {
    try {
      return await d.call('engine.status', {}, { timeoutMs: STATUS_TIMEOUT_MS });
    } catch (e) {
      if (!(e instanceof EngineUnreachableError)) throw e;
    }
    await d.sleep(STATUS_POLL_MS);
  }
  return null;
}

async function lint(d: ServiceDeps, file: string): Promise<void> {
  const r = await d.run('plutil', ['-lint', file]);
  if (r.code !== 0) throw new LaunchctlError(`plutil -lint ${file} exited ${r.code}: ${(r.stdout + r.stderr).trim()}`);
}

export async function installService(d: ServiceDeps): Promise<InstallResult> {
  const pathEnv = await preflight(d);
  const audit = await auditPoc(d);
  if (audit.blocking.length > 0) {
    throw new PocAuditError(
      `The POC audit found entries that cannot be confirmed:\n${audit.blocking
        .map((e) => `  ${e.kind} ${e.where}: ${e.detail}`)
        .join('\n')}`,
    );
  }
  const command = commandPathFor(d.home);
  await checkCommandName(d, command, audit);

  try {
    ensureDir(logsDir());
    await fs.mkdir(path.join(d.home, 'Library', 'LaunchAgents'), { recursive: true, mode: 0o755 });
    const plist = plistPath(d.home);
    await writeFileAtomic(
      plist,
      renderPlist({ nodePath: d.nodePath, repoRoot: d.repoRoot, home: d.home, pathEnv }),
      0o644,
    );
    await lint(d, plist);
    await bootout(d, LABEL);
    await bootstrap(d, plist);
    await repointPoc(d, audit);
    await fs.mkdir(path.dirname(command), { recursive: true });
    await writeFileAtomic(
      command,
      renderLauncher({ nodePath: d.nodePath, cliPath: cliPathOf(d.repoRoot), pocBin: audit.pocBin }),
      0o755,
    );
    await registerMcp(d, command);
    const record: InstallRecord = {
      version: 1,
      label: LABEL,
      plist,
      node: d.nodePath,
      repo_root: d.repoRoot,
      command,
      poc_bin: audit.pocBin,
      path_env: pathEnv,
      installed_at: d.now().toISOString(),
    };
    ensureDir(path.dirname(installRecordPath()));
    await writeFileAtomic(installRecordPath(), `${JSON.stringify(record, null, 2)}\n`, 0o600);
    const status = await waitForEngine(d);
    return { record, audit, status };
  } catch (e) {
    if (e instanceof Error) e.message = `${e.message}\nRun friday install again after fixing this.`;
    throw e;
  }
}

export async function uninstallService(d: ServiceDeps): Promise<void> {
  const record = readInstallRecord();
  await bootout(d, LABEL);
  await fs.rm(plistPath(d.home), { force: true });
  const command = commandPathFor(d.home);
  const text = await fs.readFile(command, 'utf8').catch(() => null);
  if (text !== null && text.split('\n')[1] === LAUNCHER_MARKER) {
    const candidates = [parsePocFromLauncher(text), record?.poc_bin ?? null, DEFAULT_POC_BIN.replace(/^~/, d.home)];
    let poc: string | null = null;
    for (const c of candidates) {
      if (c !== null && (await exists(c))) {
        poc = c;
        break;
      }
    }
    await fs.rm(command, { force: true });
    if (poc !== null) await fs.symlink(poc, command);
  }
  if (d.claudeBin === null) {
    d.out(
      'Claude Code was not found, so the friday MCP server was not removed. Run: claude mcp remove --scope user friday',
    );
  } else {
    await unregisterMcp(d);
  }
  await fs.rm(installRecordPath(), { force: true });
}

export async function startService(d: ServiceDeps): Promise<EngineStatus> {
  try {
    return await d.call('engine.status', {}, { timeoutMs: STATUS_TIMEOUT_MS });
  } catch (e) {
    if (!(e instanceof EngineUnreachableError)) throw e;
  }
  const plist = plistPath(d.home);
  if (!(await exists(plist))) {
    throw new NotInstalledError(
      `Friday's engine is not installed. Run npm run service:install in ${path.join(d.repoRoot, 'engine')}.`,
    );
  }
  if ((await serviceState(d)).loaded) await kickstart(d);
  else await bootstrap(d, plist);
  const status = await waitForEngine(d);
  if (status === null) {
    throw new EngineSilentError(
      `The engine did not answer within ${ENGINE_START_WAIT_MS / 1000} s. See ${engineStderrLogPath()}.`,
    );
  }
  return status;
}
