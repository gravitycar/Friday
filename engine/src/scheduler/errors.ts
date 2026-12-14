import type { JobKey } from '../api/contract.js';

export class PrecheckMissingError extends Error {
  constructor(readonly job: JobKey) {
    super(`The ${job} job has a job file but no precheck in the engine's code, so its cycle cannot run.`);
  }
}

export class PrecheckTimeoutError extends Error {
  constructor(
    readonly job: JobKey,
    readonly ms: number,
  ) {
    super(`The ${job} precheck did not finish within ${Math.round(ms / 1000)} seconds.`);
  }
}

export class InvalidFindingError extends Error {
  constructor(
    readonly job: JobKey,
    readonly ref: string,
    readonly reason: string,
  ) {
    super(`The ${job} precheck returned a bad finding for ${ref}: ${reason}`);
  }
}

export class EngineAlreadyRunningError extends Error {
  constructor(readonly pid: number) {
    super(`Another Friday engine is already running (pid ${pid}).`);
  }
}

export class EngineSettingsUnavailableError extends Error {
  constructor(detail: string) {
    super(`The engine settings have not loaded: ${detail}`);
  }
}
