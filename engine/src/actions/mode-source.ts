import type { JobKey, JobMode } from '../api/contract.js';
import { loadJob } from '../jobs/job-file.js';
import { loadEngineSettings, resolvedCheckout, type EngineSettingsFile } from '../settings/engine-settings.js';
import { JobModeUnavailableError } from './errors.js';

export interface ModeSource {
  modeFor(job: JobKey): Promise<JobMode>;
}

export class JobFileModeSource implements ModeSource {
  private readonly settings: () => Promise<EngineSettingsFile>;

  constructor(opts: { settings?: () => Promise<EngineSettingsFile> } = {}) {
    this.settings = opts.settings ?? (() => loadEngineSettings());
  }

  async modeFor(job: JobKey): Promise<JobMode> {
    const settings = await this.settings();
    const loaded = await loadJob(resolvedCheckout(settings), job);
    if (!loaded.ok) {
      throw new JobModeUnavailableError(job, loaded.problems.map((p) => p.message).join('; '));
    }
    return loaded.job.settings.mode;
  }
}

export class StaticModeSource implements ModeSource {
  private readonly modes: Partial<Record<JobKey, JobMode>>;

  constructor(modes: Partial<Record<JobKey, JobMode>>) {
    this.modes = modes;
  }

  modeFor(job: JobKey): Promise<JobMode> {
    const mode = this.modes[job];
    if (mode === undefined) return Promise.reject(new JobModeUnavailableError(job, 'no mode is set'));
    return Promise.resolve(mode);
  }

  set(job: JobKey, mode: JobMode): void {
    this.modes[job] = mode;
  }
}
