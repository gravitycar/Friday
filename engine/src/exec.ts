import { spawn } from 'node:child_process';
import os from 'node:os';
import readline from 'node:readline';

export interface ExecOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  killGraceMs?: number;
  maxOutputBytes?: number;
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
}

export interface ExecResult {
  code: number;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  overflowed: boolean;
  spawnError?: string;
}

export interface RunningProcess {
  readonly pid: number | undefined;
  readonly result: Promise<ExecResult>;
  stop(): void;
}

export class CommandFailedError extends Error {
  constructor(
    readonly cmd: string,
    readonly args: readonly string[],
    readonly result: ExecResult,
  ) {
    super(
      `${cmd} ${args.join(' ')} exited ${result.code}: ${result.stderr.trim() || result.stdout.trim()}`.slice(0, 2000),
    );
    this.name = 'CommandFailedError';
  }
}

const DEFAULT_MAX_OUTPUT = 64 * 1024 * 1024;

export function startProcess(cmd: string, args: readonly string[], opts: ExecOptions = {}): RunningProcess {
  const emptyResult: ExecResult = {
    code: 0,
    signal: null,
    stdout: '',
    stderr: '',
    timedOut: false,
    aborted: false,
    overflowed: false,
  };

  if (opts.signal?.aborted) {
    return {
      pid: undefined,
      result: Promise.resolve({ ...emptyResult, code: 143, aborted: true }),
      stop: () => undefined,
    };
  }

  const child = spawn(cmd, [...args], {
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    detached: true,
    shell: false,
    stdio: [opts.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });

  const state = { ...emptyResult };
  let stopping = false;
  let exited = false;
  let graceTimer: NodeJS.Timeout | undefined;
  let timeoutTimer: NodeJS.Timeout | undefined;
  const maxBytes = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;

  const killGroup = (sig: NodeJS.Signals): void => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, sig);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'ESRCH' && code !== 'EPERM') throw e;
    }
  };
  const stop = (): void => {
    if (stopping || exited) return;
    stopping = true;
    killGroup('SIGTERM');
    graceTimer = setTimeout(() => killGroup('SIGKILL'), opts.killGraceMs ?? 5000);
    graceTimer.unref();
  };

  const result = new Promise<ExecResult>((resolve) => {
    let settled = false;
    const onAbort = (): void => {
      state.aborted = true;
      stop();
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    if (opts.timeoutMs !== undefined) {
      timeoutTimer = setTimeout(() => {
        state.timedOut = true;
        stop();
      }, opts.timeoutMs);
    }

    const collect = (
      stream: NodeJS.ReadableStream,
      onLine: ((line: string) => void) | undefined,
      key: 'stdout' | 'stderr',
    ): Promise<void> =>
      new Promise((done) => {
        let bytes = 0;
        stream.on('data', (chunk: Buffer | string) => {
          bytes += chunk.length;
          if (bytes > maxBytes && !state.overflowed) {
            state.overflowed = true;
            stop();
          }
        });
        if (onLine) {
          const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
          rl.on('line', (line) => {
            if (!state.overflowed) onLine(line);
          });
          rl.on('close', done);
        } else {
          const chunks: Buffer[] = [];
          stream.on('data', (chunk: Buffer | string) => {
            if (!state.overflowed) chunks.push(Buffer.from(chunk));
          });
          stream.on('end', () => {
            state[key] = Buffer.concat(chunks).toString('utf8');
            done();
          });
        }
        stream.on('error', () => done());
      });

    const streamsDone = Promise.all([
      child.stdout ? collect(child.stdout, opts.onStdoutLine, 'stdout') : Promise.resolve(),
      child.stderr ? collect(child.stderr, opts.onStderrLine, 'stderr') : Promise.resolve(),
    ]);

    const finish = (): void => {
      if (settled) return;
      settled = true;
      if (graceTimer) clearTimeout(graceTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      opts.signal?.removeEventListener('abort', onAbort);
      resolve({ ...state });
    };

    child.on('error', (err) => {
      exited = true;
      state.code = 127;
      state.spawnError = err.message;
      finish();
    });
    child.on('close', (code, signal) => {
      exited = true;
      // The leader is gone, but a child that ignored SIGTERM may still hold the group (and the pipes). Finish it
      // now: the grace timer is cleared below, so nothing else would ever send the SIGKILL.
      if (stopping) killGroup('SIGKILL');
      state.signal = signal;
      state.code = code ?? 128 + (signal ? (os.constants.signals[signal] ?? 0) : 0);
      void streamsDone.then(finish);
    });

    if (opts.input !== undefined && child.stdin) {
      child.stdin.on('error', () => undefined);
      child.stdin.end(opts.input);
    }
  });

  return { pid: child.pid, result, stop };
}

export function runCommand(cmd: string, args: readonly string[], opts?: ExecOptions): Promise<ExecResult> {
  return startProcess(cmd, args, opts).result;
}

export async function runCommandOk(cmd: string, args: readonly string[], opts?: ExecOptions): Promise<string> {
  const result = await runCommand(cmd, args, opts);
  if (result.code !== 0 || result.timedOut || result.aborted || result.overflowed) {
    throw new CommandFailedError(cmd, args, result);
  }
  return result.stdout;
}
