import crypto from 'node:crypto';
import type { JobKey } from '../api/contract.js';
import { FieldTooLongError, InvalidTaskInputError } from './errors.js';

export const JOB_LABELS: Readonly<Record<JobKey, string>> = {
  reviews: 'Review',
  'mr-comments': 'MR Comments',
  pipelines: 'Pipelines',
  rebases: 'Rebase',
  'ad-hoc': 'Ask Friday',
};

export const LIMITS = {
  name: 200,
  subject: 80,
  ref: 300,
  description: 4000,
  notes: 32000,
  promptBytes: 1_048_576,
} as const;

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

export function newHandle(): string {
  const bytes = crypto.randomBytes(10);
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  return `tk_${out}`;
}

export function charLength(s: string): number {
  return Array.from(s).length;
}

export function shortRef(ref: string): string {
  const bang = ref.indexOf('!');
  if (bang < 0) return ref;
  const slash = ref.lastIndexOf('/', bang);
  return slash < 0 ? ref : ref.slice(slash + 1);
}

export function taskName(p: { job: JobKey; ref: string; subject: string; label?: string }): string {
  let subject = p.subject.replace(/\s+/g, ' ').trim();
  if (subject === '') throw new InvalidTaskInputError('A task subject must not be empty');
  const chars = Array.from(subject);
  if (chars.length > LIMITS.subject) subject = chars.slice(0, LIMITS.subject - 1).join('') + '…';
  return `${p.label ?? JOB_LABELS[p.job]} ${shortRef(p.ref)}, ${subject}`;
}

export function checkText(field: 'description' | 'notes' | 'prompt' | 'name' | 'ref', value: string): void {
  if (field === 'prompt') {
    const bytes = Buffer.byteLength(value);
    if (bytes > LIMITS.promptBytes) throw new FieldTooLongError(field, LIMITS.promptBytes, bytes);
    return;
  }
  const limit = LIMITS[field];
  const length = charLength(value);
  if (length > limit) throw new FieldTooLongError(field, limit, length);
  if (field === 'ref' && (length === 0 || /[\r\n]/.test(value))) {
    throw new InvalidTaskInputError('A ref must be one non-empty line');
  }
  if (field === 'name' && (length === 0 || /[\r\n]/.test(value))) {
    throw new InvalidTaskInputError('A task name must be one non-empty line');
  }
}
