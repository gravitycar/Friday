import { redactString } from '../log.js';

export class GitLabError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class GitLabRefusedError extends GitLabError {}

export class MergeRefusedError extends GitLabRefusedError {
  constructor(message: string) {
    super(message);
  }
}

export class WriteRefusedError extends GitLabRefusedError {
  constructor(message: string) {
    super(message);
  }
}

export class InvalidApiPathError extends GitLabError {
  constructor(path: string, reason: string) {
    super(`Refused API path "${path.slice(0, 200)}": ${reason}`);
  }
}

export class GitLabAuthError extends GitLabError {
  constructor(method: string, path: string) {
    super(`GitLab refused the token for ${method} ${path}. Run: friday token setup gitlab`);
  }
}

export class GitLabHttpError extends GitLabError {
  constructor(
    readonly status: number,
    readonly method: string,
    readonly path: string,
    excerpt: string,
  ) {
    super(`GitLab ${method} ${path} failed with ${status}: ${redactString(excerpt).slice(0, 200)}`);
  }
}

export class GitLabForbiddenError extends GitLabHttpError {}

export class GitLabNotFoundError extends GitLabHttpError {}

export class GitLabNetworkError extends GitLabError {
  constructor(method: string, path: string, detail: string) {
    super(`GitLab ${method} ${path} did not complete: ${detail}`);
  }
}

export class GitLabResponseError extends GitLabError {}

export class GitLabPaginationError extends GitLabError {
  constructor(path: string, maxPages: number) {
    super(`GitLab ${path} has more than ${maxPages} pages`);
  }
}

export class GitLabRateLimitedError extends GitLabError {
  constructor(readonly retryAt: Date) {
    super(`GitLab is rate limiting requests until ${retryAt.toISOString()}`);
  }
}
