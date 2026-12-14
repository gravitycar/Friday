export class PermissionConfigError extends Error {
  override get name(): string {
    return this.constructor.name;
  }
}

export class CommandLineError extends PermissionConfigError {}

export class RunSettingsInputError extends PermissionConfigError {}

export class GuardSourceMissingError extends PermissionConfigError {}

export class RunSettingsInvalidError extends PermissionConfigError {
  constructor(readonly problems: readonly string[]) {
    super(`run settings are not valid: ${problems.join('; ')}`);
  }
}
