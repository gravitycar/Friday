import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const ROOT_ENV = 'FRIDAY_ROOT';

export class InvalidRootError extends Error {}

export class SocketPathTooLongError extends Error {}

export const MAX_SOCKET_PATH_BYTES = 103;

export function fridayRoot(): string | undefined {
  const raw = process.env[ROOT_ENV];
  if (raw === undefined || raw === '') return undefined;
  if (!path.isAbsolute(raw)) throw new InvalidRootError(`${ROOT_ENV} must be an absolute path, got "${raw}"`);
  const resolved = path.resolve(raw);
  const poc = path.join(os.homedir(), '.friday');
  if (resolved === poc || resolved.startsWith(poc + path.sep)) {
    throw new InvalidRootError(`${ROOT_ENV} must not point into the POC's ${poc}`);
  }
  return resolved;
}

export function appSupportDir(): string {
  const root = fridayRoot();
  return root ? path.join(root, 'app-support') : path.join(os.homedir(), 'Library', 'Application Support', 'Friday');
}

export function logsDir(): string {
  const root = fridayRoot();
  return root ? path.join(root, 'logs') : path.join(os.homedir(), 'Library', 'Logs', 'Friday');
}

export function workRoot(): string {
  const root = fridayRoot();
  return root ? path.join(root, 'work') : path.join(os.homedir(), 'Library', 'Friday');
}

export function runFilesRoot(): string {
  return path.join(appSupportDir(), 'runs');
}

export function snapshotsRoot(): string {
  return path.join(workRoot(), 'snapshots');
}

export function dbPath(): string {
  return path.join(appSupportDir(), 'friday.db');
}

export function engineSettingsPath(): string {
  return path.join(appSupportDir(), 'settings.json');
}

export function engineLockPath(): string {
  return path.join(appSupportDir(), 'engine.lock');
}

export function apiSocketPath(): string {
  const socket = path.join(appSupportDir(), 'engine.sock');
  const length = Buffer.byteLength(socket);
  if (length > MAX_SOCKET_PATH_BYTES) {
    throw new SocketPathTooLongError(
      `Socket path is ${length} bytes, over the ${MAX_SOCKET_PATH_BYTES} byte limit: ${socket}`,
    );
  }
  return socket;
}

export function engineLogPath(): string {
  return path.join(logsDir(), 'engine.log');
}

export function installRecordPath(): string {
  return path.join(appSupportDir(), 'install.json');
}

export function engineStdoutLogPath(): string {
  return path.join(logsDir(), 'engine.stdout.log');
}

export function engineStderrLogPath(): string {
  return path.join(logsDir(), 'engine.stderr.log');
}

export function ensureDir(dir: string): string {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}
