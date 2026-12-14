import { JobModeUnavailableError } from '../actions/errors.js';
import type { ModeSource } from '../actions/mode-source.js';
import type { JobKey, JobMode } from '../api/contract.js';
import { problemLine } from './error-items.js';
import type { JobLibrary } from './library.js';

export class LiveJobModeSource implements ModeSource {
  constructor(private readonly library: JobLibrary) {}

  async modeFor(job: JobKey): Promise<JobMode> {
    const status = await this.library.reload(job);
    if (status.job === null) {
      const first = status.problems[0];
      throw new JobModeUnavailableError(
        job,
        first === undefined ? 'no good version of the job file' : problemLine(first),
      );
    }
    return status.job.settings.mode;
  }
}
