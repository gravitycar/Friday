import type { TokenStore } from '../credentials/tokens.js';
import type { GitLabReader } from '../gitlab/client.js';
import type { Logger } from '../log.js';
import type { EngineSettingsFile } from '../settings/engine-settings.js';
import { CloneManager } from './clones.js';
import { KeyedMutex } from './mutex.js';
import { WorkFolders } from './work-folders.js';

export * from './clones.js';
export * from './errors.js';
export * from './git.js';
export * from './mutex.js';
export * from './work-folders.js';

export interface Workspace {
  clones: CloneManager;
  folders: WorkFolders;
}

export function createWorkspace(opts: {
  settings: () => EngineSettingsFile;
  tokens: TokenStore;
  gitlab: GitLabReader;
  logger?: Logger;
}): Workspace {
  const mutex = new KeyedMutex();
  const clones = new CloneManager({ settings: opts.settings, tokens: opts.tokens, logger: opts.logger, mutex });
  const folders = new WorkFolders({ clones, gitlab: opts.gitlab, logger: opts.logger, mutex });
  return { clones, folders };
}
