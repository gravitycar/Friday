export class StoreError extends Error {
  override get name(): string {
    return this.constructor.name;
  }
}

export class TaskNotFoundError extends StoreError {
  constructor(handle: string) {
    super(`No task with handle ${handle}`);
  }
}

export class ClosedTaskError extends StoreError {
  constructor(taskName: string, status: string) {
    super(`Task "${taskName}" is ${status} and a closed task never reopens`);
  }
}

export class OpenTaskExistsError extends StoreError {
  constructor(public readonly existingName: string) {
    super(`An open task already exists for this ref: "${existingName}"`);
  }
}

export class ParentHasOpenChildrenError extends StoreError {
  constructor(taskName: string, children: string[]) {
    super(`Task "${taskName}" cannot close while these child tasks are open: ${children.join('; ')}`);
  }
}

export class NotAwaitingApprovalError extends StoreError {
  constructor(taskName: string) {
    super(`Task "${taskName}" is not waiting for approval`);
  }
}

export class NotApprovedError extends StoreError {
  constructor(taskName: string) {
    super(`Task "${taskName}" is not approved and cannot run`);
  }
}

export class FieldTooLongError extends StoreError {
  constructor(
    public readonly field: string,
    public readonly limit: number,
    public readonly actual: number,
  ) {
    super(`${field} is ${actual}, over the limit of ${limit}`);
  }
}

export class InvalidTaskInputError extends StoreError {}

export class RunNotFoundError extends StoreError {
  constructor(runId: number) {
    super(`No run with id ${runId}`);
  }
}

export class RunAlreadyOpenError extends StoreError {
  constructor(taskName: string) {
    super(`Task "${taskName}" already has a run in progress`);
  }
}

export class RunAlreadyEndedError extends StoreError {
  constructor(runId: number) {
    super(`Run ${runId} has already ended`);
  }
}

export class StoreTooNewError extends StoreError {
  constructor(file: string, found: number, supported: number) {
    super(`Database ${file} is schema version ${found}, but this engine supports up to ${supported}`);
  }
}
