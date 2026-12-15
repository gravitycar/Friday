import type { JobActionCheck } from '../../actions/types.js';
import { promptValues } from '../../runs/prompt.js';
import type { JobFile } from '../job-file.js';

export const MAX_RETRIES_PER_COMMIT = 2;

export class JobSettingsMissingError extends Error {
  constructor(job: string) {
    super(`The ${job} job has no good version of its job file, so its retry limit is unknown.`);
    this.name = 'JobSettingsMissingError';
  }
}

export function retryLimit(job: JobFile | null): number {
  if (job === null) throw new JobSettingsMissingError('pipelines');
  const configured = job.settings.options['retry_limit'];
  const value = typeof configured === 'number' ? configured : MAX_RETRIES_PER_COMMIT;
  return Math.min(value, MAX_RETRIES_PER_COMMIT);
}

export function pipelinesRetryCheck(liveJob: () => JobFile | null): JobActionCheck {
  return (_req, prepared, env) => {
    const scope = prepared.scope;
    if (scope === null) return Promise.resolve('retry_job has no commit and job name to count against');
    const split = scope.indexOf(':');
    const sha = scope.slice(0, split);
    const name = scope.slice(split + 1);
    let pipelineSha: string | undefined;
    try {
      pipelineSha = promptValues(env.task)['pipeline_sha'];
    } catch {
      pipelineSha = undefined;
    }
    if (pipelineSha === undefined)
      return Promise.resolve("the task's pipeline commit cannot be read, so no job can be retried");
    if (pipelineSha !== sha) {
      return Promise.resolve(
        `${name} is on commit ${sha.slice(0, 8)}, not this task's pipeline commit ${pipelineSha.slice(0, 8)}`,
      );
    }
    const limit = retryLimit(liveJob());
    const used = env.store.actions.count({ job: 'pipelines', action: 'retry_job', result: 'done', scope });
    if (used < limit) return Promise.resolve(null);
    return Promise.resolve(
      `${name} was already retried ${used} times for commit ${sha.slice(0, 8)}; the limit is ${limit}`,
    );
  };
}
