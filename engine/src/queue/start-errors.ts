import { BartlebyResumeOpenError, BartlebyRunnerError, BartlebyUnreachableError } from '../bartleby/errors.js';
import { CommandFailedError } from '../exec.js';
import { GitLabHttpError, GitLabNetworkError, GitLabRateLimitedError } from '../gitlab/errors.js';
import { FolderInUseError, MrHeadMovedError } from '../workspace/errors.js';

export type StartErrorKind = 'head-moved' | 'transient' | 'escalate';

export const START_FAILURE_LIMIT = 3;
export const TRANSIENT_DELAY_MS = 10 * 60_000;
export const HEAD_MOVED_DELAY_MS = 2 * 60 * 60_000;

export function classifyStartError(err: unknown): { kind: StartErrorKind; message: string } {
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof MrHeadMovedError) return { kind: 'head-moved', message };
  if (
    err instanceof CommandFailedError ||
    err instanceof GitLabRateLimitedError ||
    err instanceof GitLabNetworkError ||
    (err instanceof GitLabHttpError && err.status >= 500) ||
    err instanceof FolderInUseError ||
    err instanceof BartlebyUnreachableError ||
    err instanceof BartlebyResumeOpenError ||
    (err instanceof BartlebyRunnerError && err.transient) ||
    (err instanceof TypeError && /fetch/i.test(message))
  ) {
    return { kind: 'transient', message };
  }
  return { kind: 'escalate', message };
}
