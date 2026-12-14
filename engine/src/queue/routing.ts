import type { Host } from '../api/contract.js';
import { jobDefinition } from '../jobs/registry.js';
import type { TaskRecord } from '../store/index.js';

export type Route = { kind: 'run'; host: Host } | { kind: 'engine' } | { kind: 'refuse'; message: string };

const HOST_LABELS: Record<Host, string> = { mac: 'the Mac', bartleby: 'Bartleby' };

export function routeTask(task: TaskRecord): Route {
  const def = jobDefinition(task.job);
  if (task.run_host !== null) {
    if (def.hosts[task.run_host] !== undefined) return { kind: 'run', host: task.run_host };
    return {
      kind: 'refuse',
      message: `This task asks to run on ${HOST_LABELS[task.run_host]}, but the ${task.job} job cannot run there.`,
    };
  }
  if (def.hosts.mac !== undefined) return { kind: 'run', host: 'mac' };
  return { kind: 'engine' };
}
