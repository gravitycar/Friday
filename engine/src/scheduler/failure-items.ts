import type { JobKey } from '../api/contract.js';
import { TokenMissingError, InvalidTokenFormatError, KeychainError } from '../credentials/tokens.js';
import { GitLabAuthError, GitLabHttpError, GitLabNetworkError, GitLabRateLimitedError } from '../gitlab/errors.js';
import type { Logger } from '../log.js';
import type { Store, TaskRecord } from '../store/index.js';
import { PrecheckTimeoutError } from './errors.js';

export type CycleFailureKind = 'transient' | 'credential' | 'error';

export const PRECHECK_ITEM_LABEL = 'Precheck failed';
export const GITLAB_ACCESS_LABEL = 'GitLab access';
export const GITLAB_ACCESS_REF = 'gitlab-access';
export const TRANSIENT_ITEM_THRESHOLD = 3;

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function classifyCycleError(err: unknown): { kind: CycleFailureKind; message: string } {
  if (err instanceof GitLabRateLimitedError) {
    return { kind: 'transient', message: `GitLab asked Friday to wait until ${err.retryAt.toISOString()}` };
  }
  if (
    err instanceof PrecheckTimeoutError ||
    err instanceof GitLabNetworkError ||
    (err instanceof GitLabHttpError && err.status >= 500) ||
    err instanceof TypeError
  ) {
    return { kind: 'transient', message: messageOf(err) };
  }
  if (
    err instanceof TokenMissingError ||
    err instanceof InvalidTokenFormatError ||
    err instanceof KeychainError ||
    err instanceof GitLabAuthError
  ) {
    return { kind: 'credential', message: messageOf(err) };
  }
  return { kind: 'error', message: messageOf(err) };
}

const precheckRef = (job: JobKey): string => `precheck:${job}`;

export class CycleFailureItems {
  private readonly counts = new Map<JobKey, number>();
  private readonly lastMessage = new Map<string, string>();

  constructor(
    private readonly store: Store,
    private readonly log: Logger,
  ) {}

  report(job: JobKey, err: unknown): void {
    const { kind, message } = classifyCycleError(err);
    const count = (this.counts.get(job) ?? 0) + 1;
    this.counts.set(job, count);
    if (kind === 'transient') {
      this.log.warn('cycle failed with a transient error', { job, count, message });
      if (count < TRANSIENT_ITEM_THRESHOLD) return;
    }
    if (kind === 'credential') {
      this.raise(
        job,
        GITLAB_ACCESS_REF,
        GITLAB_ACCESS_LABEL,
        message,
        this.credentialBody(message),
        this.findAccessItem(),
      );
      return;
    }
    const ref = precheckRef(job);
    this.raise(
      job,
      ref,
      PRECHECK_ITEM_LABEL,
      message,
      `${message}\n\nThe job keeps its schedule, and Friday closes this item by itself when a cycle succeeds.`,
      this.store.tasks.openFor(job, ref),
    );
  }

  resolve(job: JobKey): void {
    this.counts.delete(job);
    const ref = precheckRef(job);
    const item = this.store.tasks.openFor(job, ref);
    if (item !== undefined && item.name.startsWith(`${PRECHECK_ITEM_LABEL} `)) {
      this.store.tasks.close(item.handle, 'done-auto', { note: 'The precheck ran cleanly again.' });
      this.lastMessage.delete(ref);
      this.log.info('precheck failure item closed', { task: item.name });
    }
    const access = this.findAccessItem();
    if (access !== undefined && access.name.startsWith(`${GITLAB_ACCESS_LABEL} `)) {
      this.store.tasks.close(access.handle, 'done-auto', { note: "GitLab accepts Friday's token again." });
      this.lastMessage.delete(GITLAB_ACCESS_REF);
      this.log.info('gitlab access item closed', { task: access.name });
    }
  }

  private credentialBody(message: string): string {
    return `${message}\n\nFriday skips every job's cycle until GitLab accepts its token. Friday closes this item by itself once it does.`;
  }

  private findAccessItem(): TaskRecord | undefined {
    return this.store.tasks.listOpen().find((t) => t.ref === GITLAB_ACCESS_REF && t.parent_handle === null);
  }

  private raise(
    job: JobKey,
    ref: string,
    label: string,
    message: string,
    description: string,
    open: TaskRecord | undefined,
  ): void {
    if (open === undefined) {
      const task = this.store.tasks.create({
        job,
        ref,
        subject: message,
        label,
        created_by: 'job',
        status: 'needs feedback',
        description,
      });
      this.lastMessage.set(ref, message);
      this.log.warn('cycle failure item opened', { task: task.name });
      return;
    }
    if (!open.name.startsWith(`${label} `)) {
      this.log.error('cycle failure item could not be opened: the ref is held by another task', {
        job,
        ref,
        task: open.name,
      });
      return;
    }
    if (this.lastMessage.get(ref) === message) return;
    this.store.tasks.appendNote(open.handle, `Still failing: ${message}`);
    this.lastMessage.set(ref, message);
  }
}
