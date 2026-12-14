import fs from 'node:fs';
import path from 'node:path';
import { EngineAlreadyRunningError } from './scheduler/errors.js';
import { engineLockPath, ensureDir } from './paths.js';

export interface EngineLock {
  release(): void;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function tryWrite(file: string): boolean {
  try {
    fs.writeFileSync(file, String(process.pid), { flag: 'wx', mode: 0o600 });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
}

export function acquireEngineLock(file: string = engineLockPath()): EngineLock {
  ensureDir(path.dirname(file));
  if (!tryWrite(file)) {
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8').trim();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      text = '';
    }
    const pid = /^\d+$/.test(text) ? Number(text) : null;
    if (pid !== null && alive(pid)) throw new EngineAlreadyRunningError(pid);
    fs.rmSync(file, { force: true });
    if (!tryWrite(file)) {
      const again = Number(fs.readFileSync(file, 'utf8').trim());
      throw new EngineAlreadyRunningError(Number.isInteger(again) ? again : 0);
    }
  }
  return {
    release: () => {
      try {
        if (fs.readFileSync(file, 'utf8').trim() === String(process.pid)) fs.rmSync(file, { force: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    },
  };
}
