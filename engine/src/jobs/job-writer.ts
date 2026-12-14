import fs from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import type { JobFieldChange } from '../api/contract.js';
import { type AtomicWriteHooks, writeFileAtomic } from '../atomic-write.js';
import {
  FrontMatterError,
  InvalidJobValueError,
  JobFieldNotEditableError,
  JobFileChangedError,
  JobFileFormatError,
  JobFileInvalidError,
  WriterInvariantError,
} from './errors.js';
import { splitFrontMatter, spliceScalar, topLevelPairs } from './front-matter.js';
import { type JobFile, jobFolder, jobNextRuns, parseJobFile, relJobFile, validateJobField } from './job-file.js';
import { editableFields, jobDefinition } from './registry.js';
import path from 'node:path';

export interface FieldWriteResult {
  job: JobFile;
  next_runs: Date[];
}

export interface WriterHooks extends AtomicWriteHooks {
  afterRead?: () => void | Promise<void>;
}

function topLevelValues(text: string): Map<string, unknown> {
  const fm = splitFrontMatter(text);
  const out = new Map<string, unknown>();
  for (const [k, pair] of topLevelPairs(fm)) {
    const node = pair.value as { toJS?: (d: unknown) => unknown; value?: unknown } | null;
    out.set(k, node && typeof node.toJS === 'function' ? node.toJS(fm.doc) : node);
  }
  return out;
}

async function run(
  checkout: string,
  change: JobFieldChange,
  now: Date | undefined,
  write: boolean,
  hooks: WriterHooks | undefined,
): Promise<FieldWriteResult> {
  const def = jobDefinition(change.job);
  if (!editableFields(def).includes(change.field)) throw new JobFieldNotEditableError(change.job, change.field);

  const reason = validateJobField(change.field, change.value);
  if (reason !== null) throw new InvalidJobValueError(change.job, change.field, reason);

  const folder = jobFolder(checkout, change.job);
  const file = path.join(folder, 'job.md');
  let oldText: string;
  try {
    oldText = await fs.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new JobFileFormatError(change.field, `${relJobFile(change.job)} is missing`);
    }
    throw err;
  }
  await hooks?.afterRead?.();

  let newText: string;
  try {
    newText = spliceScalar(splitFrontMatter(oldText), change.field, change.value);
  } catch (err) {
    if (err instanceof FrontMatterError) {
      throw new JobFileInvalidError(
        err.problems.map((p) => ({ file: relJobFile(change.job), field: p.field, line: p.line, message: p.message })),
      );
    }
    throw err;
  }

  const parsed = parseJobFile(change.job, newText, { folder, file });
  if (!parsed.ok) throw new JobFileInvalidError(parsed.problems);

  const oldValues = topLevelValues(oldText);
  const newValues = topLevelValues(newText);
  const oldFm = splitFrontMatter(oldText);
  const newFm = splitFrontMatter(newText);
  if (oldFm.body !== newFm.body) throw new WriterInvariantError('the prompt body would change');
  for (const [k, v] of oldValues) {
    if (k !== change.field && !isDeepStrictEqual(v, newValues.get(k))) {
      throw new WriterInvariantError(`the field "${k}" would change`);
    }
  }
  if (oldValues.size !== newValues.size) throw new WriterInvariantError('the set of fields would change');
  const oldLines = oldText.split('\n');
  const newLines = newText.split('\n');
  const differing = oldLines.length === newLines.length ? oldLines.filter((l, i) => l !== newLines[i]).length : -1;
  if (differing !== 1 && oldText !== newText) throw new WriterInvariantError('more than one line would change');

  if (write && oldText !== newText) {
    const current = await fs.readFile(file, 'utf8');
    if (current !== oldText) throw new JobFileChangedError(relJobFile(change.job));
    await writeFileAtomic(file, newText, undefined, hooks);
  }
  return { job: parsed.job, next_runs: jobNextRuns(parsed.job.settings, now ?? new Date()) };
}

export function checkJobField(checkout: string, change: JobFieldChange, now?: Date): Promise<FieldWriteResult> {
  return run(checkout, change, now, false, undefined);
}

export function setJobField(
  checkout: string,
  change: JobFieldChange,
  now?: Date,
  hooks?: WriterHooks,
): Promise<FieldWriteResult> {
  return run(checkout, change, now, true, hooks);
}
