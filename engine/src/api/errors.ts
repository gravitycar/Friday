import type { ApiError } from './contract.js';
import { MalformedActionRequestError } from '../actions/errors.js';
import { GitLabError, GitLabNotFoundError, InvalidApiPathError } from '../gitlab/errors.js';
import {
  EngineSettingsError,
  InvalidJobValueError,
  JobFieldNotEditableError,
  JobFileChangedError,
  JobFileFormatError,
  JobFileInvalidError,
} from '../jobs/errors.js';
import type { Logger } from '../log.js';
import { EngineControlNotAllowedError } from '../queue/errors.js';
import { EngineSettingsUnavailableError } from '../scheduler/errors.js';
import {
  ClosedTaskError,
  FieldTooLongError,
  InvalidTaskInputError,
  NotAwaitingApprovalError,
  OpenTaskExistsError,
  ParentHasOpenChildrenError,
  TaskNotFoundError,
} from '../store/index.js';

export type RefusalCode = 'not_found' | 'not_allowed' | 'invalid_value' | 'engine_error';

export class ApiRefusal extends Error {
  constructor(
    readonly code: RefusalCode,
    message: string,
    readonly field: string | null = null,
  ) {
    super(message);
  }
}

export class ApiSocketInUseError extends Error {}

export const UNEXPECTED_MESSAGE = "Friday's engine hit an unexpected error. The engine log has the details.";

function refusal(code: RefusalCode, message: string, field: string | null = null): ApiError {
  return { code, message, field };
}

export function jobFileProblemsText(err: JobFileInvalidError): string {
  const text = err.problems.map((p) => (p.line === null ? p.message : `line ${p.line}: ${p.message}`)).join('; ');
  return text === '' ? err.message : text;
}

export function toApiError(err: unknown, log: Logger): ApiError {
  if (err instanceof ApiRefusal) return refusal(err.code, err.message, err.field);
  if (err instanceof TaskNotFoundError) return refusal('not_found', 'Friday has no such task.');
  if (
    err instanceof ClosedTaskError ||
    err instanceof NotAwaitingApprovalError ||
    err instanceof ParentHasOpenChildrenError ||
    err instanceof EngineControlNotAllowedError ||
    err instanceof JobFieldNotEditableError
  ) {
    return refusal('not_allowed', err.message);
  }
  if (err instanceof OpenTaskExistsError) {
    return refusal('not_allowed', `${err.existingName} is already open for that ref.`);
  }
  if (err instanceof FieldTooLongError) return refusal('invalid_value', err.message, err.field);
  if (err instanceof InvalidTaskInputError) return refusal('invalid_value', err.message);
  if (err instanceof MalformedActionRequestError) return refusal('invalid_value', err.message, err.field);
  if (err instanceof InvalidApiPathError) return refusal('invalid_value', err.message, 'path');
  if (err instanceof GitLabNotFoundError) return refusal('not_found', err.message);
  if (err instanceof GitLabError) return refusal('engine_error', err.message);
  if (err instanceof JobFileChangedError) return refusal('not_allowed', err.message);
  if (err instanceof InvalidJobValueError) return refusal('invalid_value', err.message, err.field);
  if (err instanceof JobFileInvalidError) {
    return refusal('invalid_value', jobFileProblemsText(err), err.problems[0]?.field ?? null);
  }
  if (err instanceof JobFileFormatError) return refusal('invalid_value', err.message, err.field);
  if (err instanceof EngineSettingsError) return refusal('invalid_value', err.message, err.field);
  if (err instanceof EngineSettingsUnavailableError) {
    return refusal('engine_error', err.message);
  }
  log.error('api handler failed', { error: err, stack: err instanceof Error ? err.stack : undefined });
  return refusal('engine_error', UNEXPECTED_MESSAGE);
}
