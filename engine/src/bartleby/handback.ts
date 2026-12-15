import type { JobFile } from '../jobs/job-file.js';
import type { Logger } from '../log.js';
import type { TaskRecord } from '../store/index.js';
import type { BartlebyRemoteApi } from './remote.js';
import type { HandbackFiles } from './protocol.js';

export interface HandbackContext {
  task: TaskRecord;
  job: JobFile;
  runId: number;
  runKey: string;
  folder: string;
  cloneHead: string | null;
  files: HandbackFiles;
  remote: Pick<BartlebyRemoteApi, 'readFile'>;
  log: Logger;
}

export interface HandbackProcessor {
  process(ctx: HandbackContext): Promise<{ reported: boolean }>;
}

export const NO_HANDBACK: HandbackProcessor = {
  process: () => Promise.resolve({ reported: false }),
};
