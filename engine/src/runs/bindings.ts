import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { JobKey, JobMode } from '../api/contract.js';
import type { GateContext } from '../actions/types.js';

export interface RunBinding {
  token: string;
  task: string;
  runId: number;
  job: JobKey;
  runMode: JobMode;
  reported: boolean;
  finishNotes: string | null;
  expired: boolean;
}

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

function base32(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

export class RunBindings {
  private readonly active = new Map<string, RunBinding>();

  issue(b: { task: string; runId: number; job: JobKey; runMode: JobMode }): RunBinding {
    const binding: RunBinding = {
      token: `rb_${base32(randomBytes(20))}`,
      task: b.task,
      runId: b.runId,
      job: b.job,
      runMode: b.runMode,
      reported: false,
      finishNotes: null,
      expired: false,
    };
    this.active.set(binding.token, binding);
    return binding;
  }

  resolve(token: string): RunBinding | undefined {
    const given = Buffer.from(token);
    let found: RunBinding | undefined;
    for (const [key, binding] of this.active) {
      const known = Buffer.from(key);
      if (known.length === given.length && timingSafeEqual(known, given)) found = binding;
    }
    return found;
  }

  markReported(token: string, finishNotes?: string): void {
    const binding = this.resolve(token);
    if (!binding) return;
    binding.reported = true;
    binding.finishNotes = finishNotes ?? null;
  }

  revoke(token: string): RunBinding | undefined {
    const binding = this.resolve(token);
    if (!binding) return undefined;
    this.active.delete(binding.token);
    binding.expired = true;
    return binding;
  }

  toGateContext(b: RunBinding): GateContext {
    return { task: b.task, runId: b.runId, origin: 'agent', runMode: b.runMode };
  }
}
