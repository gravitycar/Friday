import type { JobKey } from '../api/contract.js';

export interface ProblemLike {
  file: string;
  field: string | null;
  line: number | null;
  message: string;
}

export class JobConfigError extends Error {
  override get name(): string {
    return this.constructor.name;
  }
}

export class FrontMatterError extends JobConfigError {
  constructor(readonly problems: readonly { message: string; line: number | null; field: string | null }[]) {
    super(problems.map((p) => p.message).join('; '));
  }
}

export class JobFieldNotEditableError extends JobConfigError {
  constructor(
    readonly job: JobKey,
    readonly field: string,
  ) {
    super(`"${field}" cannot be edited for the ${job} job.`);
  }
}

export class InvalidJobValueError extends JobConfigError {
  constructor(
    readonly job: JobKey | null,
    readonly field: string,
    readonly reason: string,
  ) {
    super(reason);
  }
}

export class JobFileFormatError extends JobConfigError {
  constructor(
    readonly field: string,
    message: string,
  ) {
    super(message);
  }
}

export class JobFileInvalidError extends JobConfigError {
  constructor(readonly problems: readonly ProblemLike[]) {
    super(`job.md would still have problems: ${problems.map((p) => p.message).join('; ')}`);
  }
}

export class WriterInvariantError extends JobConfigError {}

export class JobFileChangedError extends JobConfigError {
  constructor(file: string) {
    super(`${file} changed while Friday was saving it. Nothing was written; try again.`);
  }
}

export class MissingPlaceholderValueError extends JobConfigError {
  constructor(readonly placeholder: string) {
    super(`No value was given for the placeholder {{${placeholder}}}.`);
  }
}

export class PlaceholderConflictError extends JobConfigError {
  constructor(readonly placeholder: string) {
    super(`The placeholder {{${placeholder}}} is filled by Friday and cannot be overridden.`);
  }
}

export class EngineSettingsError extends JobConfigError {
  constructor(
    readonly field: string,
    message: string,
  ) {
    super(message);
  }
}

export class UnknownRepoError extends JobConfigError {
  constructor(readonly project: string) {
    super(`No repo "${project}" is configured in the engine settings.`);
  }
}

export class JobErrorItemConflictError extends JobConfigError {
  constructor(
    readonly job: JobKey,
    readonly taskName: string,
  ) {
    super(`An open task "${taskName}" already uses the job file ref for ${job}, so no error item was opened.`);
  }
}
