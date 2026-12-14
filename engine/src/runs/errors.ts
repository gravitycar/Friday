export class RunLaunchError extends Error {
  override get name(): string {
    return this.constructor.name;
  }
}

export class HostNotAllowedError extends RunLaunchError {
  constructor(
    readonly job: string,
    readonly host: string,
  ) {
    super(`The ${job} job does not run on ${host}.`);
  }
}

export class TaskPromptValuesError extends RunLaunchError {}

export class JobSnapshotError extends RunLaunchError {}

export class JobVersionUnavailableError extends RunLaunchError {
  constructor(
    readonly checkout: string,
    reason: string,
  ) {
    super(`The job version could not be read from ${checkout}: ${reason}`);
  }
}

export class AgentEnvError extends RunLaunchError {}
