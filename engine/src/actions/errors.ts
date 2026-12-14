import type { JobKey } from '../api/contract.js';

export class ActionRefusal extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'ActionRefusal';
  }
}

export class MalformedActionRequestError extends Error {
  constructor(
    readonly field: string,
    reason: string,
  ) {
    super(`Malformed action request: ${field} ${reason}`);
    this.name = 'MalformedActionRequestError';
  }
}

export class JobModeUnavailableError extends Error {
  constructor(
    readonly job: JobKey,
    reason: string,
  ) {
    super(`Cannot read the mode of the ${job} job: ${reason}`);
    this.name = 'JobModeUnavailableError';
  }
}
