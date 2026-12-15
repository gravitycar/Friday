export class BartlebyError extends Error {
  override get name(): string {
    return this.constructor.name;
  }
}

export class BartlebyUnreachableError extends BartlebyError {
  readonly transient = true;
}

export class BartlebyResumeOpenError extends BartlebyError {
  readonly transient = true;

  constructor(message = 'Mike has a Bartleby Resume session open, so Friday is waiting.') {
    super(message);
  }
}

export class BartlebyRunnerError extends BartlebyError {
  readonly transient: boolean;

  constructor(
    readonly step: string,
    readonly code: number,
    readonly stderrTail: string,
    message?: string,
  ) {
    super(
      message ??
        `The Bartleby runner's ${step} step failed with exit ${code}${stderrTail.trim() === '' ? '.' : `: ${stderrTail.trim()}`}`,
    );
    this.transient = code === 73;
  }
}

export class BranchMovedError extends BartlebyError {
  readonly transient = false;

  constructor(
    readonly expected: string,
    readonly actual: string,
  ) {
    super(
      `The branch moved from ${expected.slice(0, 8)} to ${actual.slice(0, 8)} after Friday planned this task, so Friday did not start it.`,
    );
  }
}

export class RunFilesMismatchError extends BartlebyError {
  constructor(readonly files: readonly string[]) {
    super(`The run files on Bartleby differ from the ones Friday sent: ${files.join(', ')}.`);
  }
}
