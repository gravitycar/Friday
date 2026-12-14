import type { EngineControl as ApiControl, EngineState, Host } from '../api/contract.js';
import type { JobFile } from '../jobs/job-file.js';
import type { RunReport } from '../runs/launcher.js';
import type { TaskRecord } from '../store/index.js';

export interface HostRunRequest {
  task: TaskRecord;
  job: JobFile;
  isRetry: boolean;
  signal: AbortSignal;
}

export interface HostLauncher {
  readonly host: Host;
  ready(waiting: readonly TaskRecord[]): Promise<string | null>;
  run(req: HostRunRequest): Promise<RunReport | null>;
}

export interface QueueRunning {
  mac: number;
  bartleby: number;
}

export interface EngineControlView {
  state: EngineState;
  usage_paused_until: string | null;
  controls: ApiControl[];
  running: QueueRunning;
}
