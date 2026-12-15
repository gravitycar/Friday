import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EngineUnreachableError } from '../../src/api/client.js';
import type { EngineStatus } from '../../src/api/generated/contract-types.js';
import { runCommand, type ExecResult } from '../../src/exec.js';
import { domain, LABEL } from '../../src/service/launchd.js';
import type { ServiceDeps } from '../../src/service/install.js';

export interface Recorded {
  cmd: string;
  args: string[];
}

function result(code: number, stdout = '', stderr = ''): ExecResult {
  return { code, signal: null, stdout, stderr, timedOut: false, aborted: false, overflowed: false };
}

export class FakeSystem {
  readonly calls: Recorded[] = [];
  readonly loaded = new Set<string>();
  swiftbarDir: string | null = null;
  engineAnswers = true;
  engineStatus: EngineStatus = {
    api_version: 1,
    engine_version: '0.1.0',
    state: 'running',
    usage_paused_until: null,
    controls: ['pause', 'stop'],
    needs_me_count: 0,
    running: { mac: 0, bartleby: 0 },
  };
  readonly home: string;
  sleeps = 0;

  constructor(home?: string) {
    this.home = home ?? fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-home-')));
  }

  run = async (cmd: string, args: readonly string[]): Promise<ExecResult> => {
    this.calls.push({ cmd, args: [...args] });
    const uid = String(process.getuid?.() ?? 501);
    if (cmd === '/bin/launchctl') {
      const dom = domain(Number(uid));
      if (args[0] === 'print')
        return this.loaded.has(String(args[1])) ? result(0, '\tpid = 4211\n\tlast exit code = 0\n') : result(113);
      if (args[0] === 'bootout') {
        const had = this.loaded.delete(String(args[1]));
        return had ? result(0) : result(3);
      }
      if (args[0] === 'bootstrap') {
        const label = path.basename(String(args[2]), '.plist');
        this.loaded.add(`${dom}/${label}`);
        return result(0);
      }
      if (args[0] === 'kickstart') return result(0);
      throw new Error(`unscripted launchctl ${args.join(' ')}`);
    }
    if (cmd === 'plutil') return runCommand('plutil', args);
    if (cmd === 'defaults') return this.swiftbarDir === null ? result(1) : result(0, `${this.swiftbarDir}\n`);
    if (cmd.endsWith('claude')) return result(0);
    throw new Error(`unscripted command ${cmd} ${args.join(' ')}`);
  };

  deps(over: Partial<ServiceDeps> = {}): ServiceDeps {
    return {
      home: this.home,
      uid: process.getuid?.() ?? 501,
      nodePath: process.execPath,
      nodeVersion: process.versions.node,
      repoRoot: path.resolve(import.meta.dirname, '../../../../'),
      claudeBin: '/usr/local/bin/claude',
      run: this.run,
      call: () =>
        this.engineAnswers
          ? Promise.resolve(this.engineStatus)
          : Promise.reject(new EngineUnreachableError('/x', new Error('down'))),
      sleep: () => {
        this.sleeps += 1;
        return Promise.resolve();
      },
      now: () => new Date('2026-12-14T12:00:00.000Z'),
      out: () => undefined,
      ...over,
    };
  }

  label(): string {
    return `${domain(process.getuid?.() ?? 501)}/${LABEL}`;
  }
}
