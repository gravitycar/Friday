import type { JobKey } from '../api/contract.js';
import type { Logger } from '../log.js';
import type { Store } from '../store/index.js';
import { JobErrorItemConflictError } from './errors.js';
import type { JobFileProblem } from './job-file.js';
import { relJobFile } from './job-file.js';

export const ERROR_ITEM_LABEL = 'Job file error';
export const UNKNOWN_FOLDER_LABEL = 'Unknown job folder';

export function problemLine(p: JobFileProblem): string {
  const where = [p.line === null ? null : `line ${p.line}`, p.field].filter((x): x is string => x !== null);
  return where.length === 0 ? p.message : `${where.join(', ')}: ${p.message}`;
}

function byLine(problems: readonly JobFileProblem[]): JobFileProblem[] {
  return [...problems].sort((a, b) => (a.line ?? Infinity) - (b.line ?? Infinity));
}

export function describeProblems(file: string, problems: readonly JobFileProblem[], usingLastGood: boolean): string {
  const count = problems.length;
  const lines = byLine(problems).map((p) => `- ${problemLine(p)}`);
  const closing = usingLastGood
    ? 'Friday is still running this job with its last good version. Fix the file and Friday closes this item by itself.'
    : 'This job has no good version since the engine started, so it does not run. Fix the file and Friday closes this item by itself.';
  return `${file} has ${count} ${count === 1 ? 'problem' : 'problems'}:\n${lines.join('\n')}\n\n${closing}`;
}

export class JobErrorItems {
  private readonly reportedUnknown = new Set<string>();

  constructor(
    private readonly store: Store,
    private readonly log: Logger,
  ) {}

  report(key: JobKey, problems: readonly JobFileProblem[], usingLastGood: boolean): void {
    const ref = relJobFile(key);
    const description = describeProblems(ref, problems, usingLastGood);
    const open = this.store.tasks.openFor(key, ref);
    if (open === undefined) {
      const first = byLine(problems)[0];
      if (first === undefined) throw new Error(`report for ${key} was given no problems`);
      const task = this.store.tasks.create({
        job: key,
        ref,
        subject: problemLine(first),
        label: ERROR_ITEM_LABEL,
        created_by: 'job',
        status: 'needs feedback',
        description,
      });
      this.log.warn('job file error item opened', { task: task.name });
      return;
    }
    if (open.name.startsWith(`${ERROR_ITEM_LABEL} `)) {
      this.store.tasks.appendNote(open.handle, `Still not valid:\n${description}`);
      return;
    }
    throw new JobErrorItemConflictError(key, open.name);
  }

  resolve(key: JobKey): void {
    const ref = relJobFile(key);
    const open = this.store.tasks.openFor(key, ref);
    if (open === undefined || !open.name.startsWith(`${ERROR_ITEM_LABEL} `)) return;
    this.store.tasks.close(open.handle, 'done-auto', { note: `Fixed: ${ref} is valid again.` });
    this.log.info('job file error item closed', { task: open.name });
  }

  syncUnknown(unknown: readonly JobFileProblem[]): void {
    const present = new Set(unknown.map((p) => p.file));
    for (const p of unknown) {
      if (this.reportedUnknown.has(p.file)) continue;
      if (this.store.tasks.openFor('ad-hoc', p.file) === undefined) {
        this.store.tasks.create({
          job: 'ad-hoc',
          ref: p.file,
          subject: p.message,
          label: UNKNOWN_FOLDER_LABEL,
          created_by: 'job',
          status: 'needs feedback',
          description: `${p.message}\n\nFriday ignores this folder. Remove or rename it, and Friday closes this item by itself.`,
        });
        this.log.warn('unknown job folder item opened', { folder: p.file });
      }
      this.reportedUnknown.add(p.file);
    }
    for (const file of [...this.reportedUnknown]) {
      if (!present.has(file)) this.reportedUnknown.delete(file);
    }
    for (const task of this.store.tasks.listOpen('ad-hoc')) {
      if (!task.name.startsWith(`${UNKNOWN_FOLDER_LABEL} `) || task.parent_handle !== null) continue;
      if (present.has(task.ref) || !task.ref.startsWith('jobs/')) continue;
      this.store.tasks.close(task.handle, 'done-auto', { note: 'The folder is gone.' });
    }
  }
}
