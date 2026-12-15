import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { startProcess, type ExecResult, type RunningProcess } from '../exec.js';
import type { Logger } from '../log.js';
import { BARTLEBY_LAYOUT, BARTLEBY_USERS } from './layout.js';
import { BartlebyResumeOpenError, BartlebyRunnerError, BartlebyUnreachableError } from './errors.js';
import { BUNDLE_MAX_BYTES, OUTBOX_MAX_BYTES, RUNNER_EXIT, RUNNER_PROTOCOL, type HandbackFiles } from './protocol.js';

export const SSH_OPTS = [
  '-n',
  '-o',
  'BatchMode=yes',
  '-o',
  'ConnectTimeout=10',
  '-o',
  'ServerAliveInterval=30',
  '-o',
  'ServerAliveCountMax=4',
];

export const STAGE_COMMAND = `${BARTLEBY_LAYOUT.bin}/friday-stage`;
export const RUNNER_COMMAND = `${BARTLEBY_LAYOUT.bin}/friday-runner`;

const SAFE_WORD = /^[A-Za-z0-9_./:=@+-]+$/;
const SHORT_MS = 60_000;
const PREPARE_MS = 30 * 60_000;
const READ_MS = 10 * 60_000;
const STDERR_TAIL = 500;

export interface BartlebyRemoteApi {
  ping(signal?: AbortSignal): Promise<{ protocol: number; node: boolean }>;
  upload(stageDir: string, runKey: string, signal?: AbortSignal): Promise<void>;
  seal(runKey: string): Promise<{ files: Record<string, string>; node: boolean }>;
  prepare(runKey: string, signal?: AbortSignal): Promise<{ head: string | null }>;
  startRun(
    runKey: string,
    o: { timeoutMs: number; onStdoutLine: (l: string) => void; onStderrLine: (l: string) => void },
  ): RunningProcess;
  stopAll(): Promise<void>;
  resumeSessions(signal?: AbortSignal): Promise<string[]>;
  finish(runKey: string): Promise<HandbackFiles>;
  readFile(handle: string, which: 'outbox' | 'bundle', dest: string): Promise<void>;
  listClones(): Promise<string[]>;
  removeClone(handle: string): Promise<void>;
  removeRunFiles(runKey: string): Promise<void>;
  sweepRunFiles(): Promise<void>;
}

export interface BartlebyRemoteOptions {
  host: () => string;
  log: Logger;
  sshBin?: string;
  sftpBin?: string;
}

function checkWords(words: readonly string[]): void {
  for (const w of words) {
    if (!SAFE_WORD.test(w)) throw new BartlebyRunnerError('request', 0, '', `"${w}" is not safe to send to Bartleby.`);
  }
}

function tail(text: string): string {
  return text.trim().slice(-STDERR_TAIL);
}

function failure(step: string, res: ExecResult): Error {
  if (res.aborted) return new Error(`The ${step} step was cancelled.`);
  if (res.spawnError !== undefined) return new BartlebyUnreachableError(`ssh could not be started: ${res.spawnError}.`);
  if (res.timedOut) return new BartlebyUnreachableError(`The ${step} step on Bartleby timed out.`);
  if (res.code === 255) return new BartlebyUnreachableError('Bartleby did not answer over SSH.');
  if (res.code === RUNNER_EXIT.resumeOpen) return new BartlebyResumeOpenError();
  return new BartlebyRunnerError(step, res.code, tail(res.stderr));
}

function parse<T>(step: string, text: string, ok: (v: unknown) => v is T): T {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new BartlebyRunnerError(
      step,
      0,
      '',
      `The Bartleby runner's ${step} step printed something Friday cannot read.`,
    );
  }
  if (!ok(value))
    throw new BartlebyRunnerError(step, 0, '', `The Bartleby runner's ${step} step printed an unexpected answer.`);
  return value;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isFileInfo(v: unknown): boolean {
  return (
    v === null ||
    (isRecord(v) && ['file', 'symlink', 'other'].includes(v['kind'] as string) && typeof v['size'] === 'number')
  );
}

export class BartlebyRemote implements BartlebyRemoteApi {
  private workerChain: Promise<unknown> = Promise.resolve();

  constructor(private readonly o: BartlebyRemoteOptions) {}

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.workerChain.then(fn, fn);
    this.workerChain = next.catch(() => undefined);
    return next;
  }

  private sshArgs(role: 'owner' | 'worker', sub: string, args: readonly string[]): string[] {
    const words =
      role === 'owner'
        ? [STAGE_COMMAND, sub, ...args]
        : ['sudo', '-n', '-u', BARTLEBY_USERS.worker, '-H', RUNNER_COMMAND, sub, ...args];
    checkWords(words);
    return [...SSH_OPTS, this.o.host(), ...words];
  }

  private async call(
    role: 'owner' | 'worker',
    sub: string,
    args: readonly string[],
    opts: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<string> {
    const go = async (): Promise<string> => {
      const res = await startProcess(this.o.sshBin ?? 'ssh', this.sshArgs(role, sub, args), {
        timeoutMs: opts.timeoutMs ?? SHORT_MS,
        signal: opts.signal,
      }).result;
      if (res.code !== 0 || res.timedOut || res.aborted || res.spawnError !== undefined) throw failure(sub, res);
      return res.stdout;
    };
    return role === 'worker' ? this.serial(go) : go();
  }

  async ping(signal?: AbortSignal): Promise<{ protocol: number; node: boolean }> {
    const text = await this.call('owner', 'ping', [], { signal });
    const answer = parse(
      'ping',
      text,
      (v): v is { protocol: number; node: boolean } =>
        isRecord(v) && typeof v['protocol'] === 'number' && typeof v['node'] === 'boolean',
    );
    if (answer.protocol !== RUNNER_PROTOCOL)
      throw new BartlebyRunnerError('ping', 0, '', "Bartleby's runner is out of date. Run bartleby/provision.sh.");
    return answer;
  }

  async upload(stageDir: string, runKey: string, signal?: AbortSignal): Promise<void> {
    checkWords([runKey]);
    const remote = `${BARTLEBY_LAYOUT.runs}/${runKey}`;
    checkWords([remote]);
    const quote = (p: string): string => `"${p.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
    const batch = [
      `mkdir ${remote}`,
      `cd ${remote}`,
      `lcd ${quote(stageDir)}`,
      'put -r job',
      'put -r settings',
      'put prompt.md',
      'put run.json',
      '',
    ].join('\n');
    const batchFile = path.join(path.dirname(stageDir), 'upload.batch');
    fs.writeFileSync(batchFile, batch, { mode: 0o600 });
    const res = await startProcess(
      this.o.sftpBin ?? 'sftp',
      ['-b', batchFile, '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', this.o.host()],
      { timeoutMs: PREPARE_MS, signal },
    ).result;
    if (res.code !== 0 || res.timedOut || res.aborted || res.spawnError !== undefined) throw failure('upload', res);
  }

  async seal(runKey: string): Promise<{ files: Record<string, string>; node: boolean }> {
    const text = await this.call('owner', 'seal', [runKey]);
    return parse('seal', text, (v): v is { files: Record<string, string>; node: boolean } => {
      return (
        isRecord(v) &&
        typeof v['node'] === 'boolean' &&
        isRecord(v['files']) &&
        Object.values(v['files']).every((h) => typeof h === 'string')
      );
    });
  }

  async prepare(runKey: string, signal?: AbortSignal): Promise<{ head: string | null }> {
    const text = await this.call('worker', 'prepare', [runKey], { timeoutMs: PREPARE_MS, signal });
    return parse('prepare', text, (v): v is { head: string | null } => {
      return isRecord(v) && (v['head'] === null || typeof v['head'] === 'string');
    });
  }

  startRun(
    runKey: string,
    o: { timeoutMs: number; onStdoutLine: (l: string) => void; onStderrLine: (l: string) => void },
  ): RunningProcess {
    return startProcess(this.o.sshBin ?? 'ssh', this.sshArgs('worker', 'run', [runKey]), {
      env: { ...process.env, FRIDAY_RUN: runKey },
      timeoutMs: o.timeoutMs,
      onStdoutLine: o.onStdoutLine,
      onStderrLine: o.onStderrLine,
    });
  }

  async stopAll(): Promise<void> {
    await this.call('worker', 'stop', []);
  }

  async resumeSessions(signal?: AbortSignal): Promise<string[]> {
    const text = await this.call('worker', 'sessions', [], { signal });
    const answer = parse('sessions', text, (v): v is { resume: string[] } => {
      return isRecord(v) && Array.isArray(v['resume']) && v['resume'].every((h) => typeof h === 'string');
    });
    return answer.resume;
  }

  async finish(runKey: string): Promise<HandbackFiles> {
    const text = await this.call('worker', 'finish', [runKey]);
    return parse('finish', text, (v): v is HandbackFiles => {
      return isRecord(v) && isFileInfo(v['outbox']) && isFileInfo(v['bundle']);
    });
  }

  readFile(handle: string, which: 'outbox' | 'bundle', dest: string): Promise<void> {
    return this.serial(() => this.readFileNow(handle, which, dest));
  }

  private readFileNow(handle: string, which: 'outbox' | 'bundle', dest: string): Promise<void> {
    const args = this.sshArgs('worker', 'read', [handle, which]);
    const cap = which === 'outbox' ? OUTBOX_MAX_BYTES : BUNDLE_MAX_BYTES;
    return new Promise<void>((resolve, reject) => {
      const child = spawn(this.o.sshBin ?? 'ssh', args, { stdio: ['ignore', 'pipe', 'pipe'], shell: false });
      const sink = fs.createWriteStream(dest, { mode: 0o600, flags: 'w' });
      let bytes = 0;
      let errText = '';
      let failed: Error | null = null;
      const fail = (e: Error): void => {
        failed ??= e;
        child.kill('SIGKILL');
      };
      const timer = setTimeout(() => fail(new BartlebyUnreachableError('Reading from Bartleby timed out.')), READ_MS);
      child.stdout.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > cap) fail(new BartlebyRunnerError('read', 0, '', `The ${which} is larger than ${cap} bytes.`));
        else sink.write(chunk);
      });
      child.stderr.on('data', (d: Buffer) => {
        errText = (errText + d.toString('utf8')).slice(-STDERR_TAIL);
      });
      child.on('error', (e) => fail(new BartlebyUnreachableError(`ssh could not be started: ${e.message}.`)));
      child.on('close', (code) => {
        clearTimeout(timer);
        sink.end(() => {
          if (failed !== null) reject(failed);
          else if (code !== 0) {
            reject(
              failure('read', {
                code: code ?? 1,
                signal: null,
                stdout: '',
                stderr: errText,
                timedOut: false,
                aborted: false,
                overflowed: false,
              }),
            );
          } else resolve();
        });
      });
    });
  }

  async listClones(): Promise<string[]> {
    const text = await this.call('worker', 'list-clones', []);
    return parse('list-clones', text, (v): v is { clones: string[] } => {
      return isRecord(v) && Array.isArray(v['clones']) && v['clones'].every((h) => typeof h === 'string');
    }).clones;
  }

  async removeClone(handle: string): Promise<void> {
    await this.call('worker', 'remove-clone', [handle]);
  }

  async removeRunFiles(runKey: string): Promise<void> {
    await this.call('owner', 'remove', [runKey]);
  }

  async sweepRunFiles(): Promise<void> {
    await this.call('owner', 'sweep', []);
  }
}
