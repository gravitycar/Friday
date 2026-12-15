import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { RunningProcess } from '../../src/exec.js';
import { startProcess } from '../../src/exec.js';
import type { HandbackFiles } from '../../src/bartleby/protocol.js';
import type { BartlebyRemoteApi } from '../../src/bartleby/remote.js';

export interface FakeBartlebyOptions {
  claudeBin?: string;
  head?: string | null;
  sessions?: string[];
  clones?: string[];
  files?: HandbackFiles;
  nodeReady?: boolean;
  corruptSeal?: boolean;
  captureTo?: string;
  onCall?: (name: string) => void;
  stopDelayMs?: number;
  outbox?: string | Buffer;
  bundle?: string | Buffer;
}

export class FakeBartlebyRemote implements BartlebyRemoteApi {
  calls: string[] = [];
  failures = new Map<string, Error>();
  staged = new Map<string, string>();
  removedClones: string[] = [];
  captured = new Map<string, string>();
  reads: ('outbox' | 'bundle')[] = [];

  constructor(public opts: FakeBartlebyOptions = {}) {}

  private record(name: string): void {
    this.calls.push(name);
    this.opts.onCall?.(name);
    const failure = this.failures.get(name);
    if (failure) throw failure;
  }

  async ping(): Promise<{ protocol: number; node: boolean }> {
    this.record('ping');
    return Promise.resolve({ protocol: 1, node: this.opts.nodeReady ?? true });
  }

  async upload(stageDir: string, runKey: string): Promise<void> {
    this.record('upload');
    this.staged.set(runKey, stageDir);
    if (this.opts.captureTo !== undefined) {
      const copy = path.join(this.opts.captureTo, runKey);
      fs.cpSync(stageDir, copy, { recursive: true });
      this.captured.set(runKey, copy);
    }
    return Promise.resolve();
  }

  async seal(runKey: string): Promise<{ files: Record<string, string>; node: boolean }> {
    this.record('seal');
    const root = this.staged.get(runKey) as string;
    const files: Record<string, string> = {};
    const walk = (dir: string, rel: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        const r = rel === '' ? entry.name : `${rel}/${entry.name}`;
        if (entry.isDirectory()) walk(full, r);
        else files[r] = createHash('sha256').update(fs.readFileSync(full)).digest('hex');
      }
    };
    walk(root, '');
    if (this.opts.corruptSeal) files['prompt.md'] = '0'.repeat(64);
    return Promise.resolve({ files, node: this.opts.nodeReady ?? true });
  }

  async prepare(): Promise<{ head: string | null }> {
    this.record('prepare');
    return Promise.resolve({ head: this.opts.head ?? null });
  }

  startRun(
    runKey: string,
    o: { timeoutMs: number; onStdoutLine: (l: string) => void; onStderrLine: (l: string) => void },
  ): RunningProcess {
    this.record('startRun');
    const stage = this.staged.get(runKey) as string;
    const config = JSON.parse(fs.readFileSync(path.join(stage, 'run.json'), 'utf8')) as { argv: string[] };
    return startProcess(this.opts.claudeBin ?? '/usr/bin/true', config.argv, {
      cwd: stage,
      input: fs.readFileSync(path.join(stage, 'prompt.md'), 'utf8'),
      timeoutMs: o.timeoutMs,
      onStdoutLine: o.onStdoutLine,
      onStderrLine: o.onStderrLine,
    });
  }

  async stopAll(): Promise<void> {
    this.record('stopAll');
    if (this.opts.stopDelayMs !== undefined) await new Promise((r) => setTimeout(r, this.opts.stopDelayMs));
    this.calls.push('stopAll:done');
    return Promise.resolve();
  }

  async resumeSessions(): Promise<string[]> {
    this.record('resumeSessions');
    return Promise.resolve([...(this.opts.sessions ?? [])]);
  }

  async finish(): Promise<HandbackFiles> {
    this.record('finish');
    return Promise.resolve(this.opts.files ?? { outbox: null, bundle: null });
  }

  readFile(_handle: string, which: 'outbox' | 'bundle', dest: string): Promise<void> {
    this.calls.push('readFile');
    this.reads.push(which);
    const failure = this.failures.get('readFile');
    if (failure) return Promise.reject(failure);
    fs.writeFileSync(dest, this.opts[which] ?? '');
    return Promise.resolve();
  }

  listClones(): Promise<string[]> {
    this.calls.push('listClones');
    return Promise.resolve([...(this.opts.clones ?? [])]);
  }

  removeClone(handle: string): Promise<void> {
    this.calls.push('removeClone');
    this.removedClones.push(handle);
    return Promise.resolve();
  }

  async removeRunFiles(): Promise<void> {
    this.record('removeRunFiles');
    return Promise.resolve();
  }

  async sweepRunFiles(): Promise<void> {
    this.record('sweepRunFiles');
    return Promise.resolve();
  }
}
