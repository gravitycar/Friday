import type { Logger } from './log.js';
import { loadEngineSettings } from './settings/engine-settings.js';
import type { EngineSettingsFile } from './settings/engine-settings.js';
import { EngineSettingsUnavailableError } from './scheduler/errors.js';

export interface EngineSettingsCacheOptions {
  load?: () => Promise<EngineSettingsFile>;
  log: Logger;
}

export class EngineSettingsCache {
  private readonly load: () => Promise<EngineSettingsFile>;
  private readonly log: Logger;
  private good: EngineSettingsFile | null = null;
  private lastError: string | null = null;

  constructor(opts: EngineSettingsCacheOptions) {
    this.load = opts.load ?? (() => loadEngineSettings());
    this.log = opts.log;
  }

  async refresh(): Promise<void> {
    try {
      this.good = await this.load();
      this.lastError = null;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message !== this.lastError) {
        this.lastError = message;
        this.log.error('engine settings could not be loaded', { message, usingLastGood: this.good !== null });
      }
    }
  }

  current(): EngineSettingsFile {
    if (this.good === null) throw new EngineSettingsUnavailableError(this.lastError ?? 'no load has finished yet');
    return this.good;
  }
}
