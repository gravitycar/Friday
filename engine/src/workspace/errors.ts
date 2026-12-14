export class WorkspaceError extends Error {
  override get name(): string {
    return this.constructor.name;
  }
}

export class UnsafeWorkPathError extends WorkspaceError {}

export class UnsafeRemoteError extends WorkspaceError {}

export class GitTooOldError extends WorkspaceError {
  constructor(readonly found: string) {
    super(`git ${found} is too old; the engine needs 2.32 or newer.`);
  }
}

export class CloneMismatchError extends WorkspaceError {
  constructor(
    readonly clonePath: string,
    reason: string,
  ) {
    super(`The folder ${clonePath} is not the engine's clone: ${reason}. Nothing was changed.`);
  }
}

export class InvalidHandleError extends WorkspaceError {
  constructor(handle: string) {
    super(`"${handle}" is not a task handle.`);
  }
}

export class InvalidRefError extends WorkspaceError {}

export class MrHeadMovedError extends WorkspaceError {
  constructor(
    readonly expected: string,
    readonly actual: string,
  ) {
    super(`The MR head moved from ${expected} to ${actual}.`);
  }
}

export class WorktreeDirtyError extends WorkspaceError {
  constructor(
    readonly folder: string,
    readonly status: string,
  ) {
    super(`The review folder ${folder} has local changes, so it was not refreshed:\n${status}`);
  }
}

export class FolderInUseError extends WorkspaceError {
  constructor(readonly handle: string) {
    super(`The folder for ${handle} is in use by a run.`);
  }
}
