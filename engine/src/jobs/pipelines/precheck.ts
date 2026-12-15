import { formatMrRef, parseMrRef } from '../../actions/refs.js';
import { mrDetail, newestByName, openMrsByAuthor, pipelineJobs, projectPath } from '../../gitlab/queries.js';
import type { Job, MR, MRDetail, Pipeline } from '../../gitlab/types.js';
import { promptValues } from '../../runs/prompt.js';
import type { Finding, Precheck } from '../../scheduler/types.js';
import type { TaskRecord } from '../../store/index.js';

export interface FailedJobLine {
  job: Job;
  retriesUsed: number;
}

export const FAILED_JOBS_MAX_CHARS = 8000;

export function failedHeadPipeline(detail: MRDetail): Pipeline | null {
  const pipeline = detail.head_pipeline;
  if (pipeline === null || pipeline.status !== 'failed') return null;
  if (pipeline.sha === detail.sha) return pipeline;
  const mergeRef = `refs/merge-requests/${detail.iid}/merge`;
  const trainRef = `refs/merge-requests/${detail.iid}/train`;
  return pipeline.ref === mergeRef || pipeline.ref === trainRef ? pipeline : null;
}

export function failedJobs(jobs: readonly Job[]): Job[] {
  return [...newestByName(jobs).values()]
    .filter((j) => j.status === 'failed' && !j.allow_failure)
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id - b.id));
}

function jobBlock(project: string, line: FailedJobLine): string {
  const { job } = line;
  return [
    `- ${job.name} (stage ${job.stage}, job ${job.id}, GitLab failure reason: ${job.failure_reason ?? 'none given'}, retries already used for this commit: ${line.retriesUsed})`,
    `  log path: projects/${projectPath(project)}/jobs/${job.id}/trace`,
    `  page: ${job.web_url}`,
  ].join('\n');
}

export function describeFailedJobs(project: string, lines: readonly FailedJobLine[], pipelineId: number): string {
  if (lines.length === 0) {
    return `- GitLab names no failed job in this pipeline. It may have failed in a downstream pipeline or before any job started. Read projects/${projectPath(project)}/pipelines/${pipelineId}/bridges with gitlab_read.`;
  }
  const blocks = lines.map((l) => jobBlock(project, l));
  const more = (n: number): string => `- … and ${n} more failed jobs; read the pipeline's jobs with gitlab_read`;
  let out = '';
  let shown = 0;
  for (const block of blocks) {
    const next = out === '' ? block : `${out}\n${block}`;
    const remaining = blocks.length - shown - 1;
    const reserve = remaining > 0 ? more(remaining).length + 1 : 0;
    if (next.length + reserve > FAILED_JOBS_MAX_CHARS) break;
    out = next;
    shown += 1;
  }
  if (shown < blocks.length) out = `${out}${out === '' ? '' : '\n'}${more(blocks.length - shown)}`;
  return out;
}

export function staleTaskReason(
  task: TaskRecord,
  openMrs: ReadonlyMap<string, MR>,
  refsFound: ReadonlySet<string>,
): string | null {
  const mr = openMrs.get(task.ref);
  if (mr === undefined) return 'The merge request is no longer open.';
  if (refsFound.has(task.ref)) return null;
  let head: string | undefined;
  try {
    head = promptValues(task)['head_sha'];
  } catch {
    return null;
  }
  if (head === undefined || head === mr.sha) return null;
  return `The merge request moved to ${mr.sha.slice(0, 8)} before a run started. Friday checks that commit's pipeline on its own.`;
}

export const pipelinesPrecheck: Precheck = async (ctx) => {
  const findings: Finding[] = [];
  const openMrs = new Map<string, MR>();
  const scanned = new Set<string>();

  for (const repo of ctx.repos) {
    ctx.signal.throwIfAborted();
    const project = repo.project;
    scanned.add(project);
    const mrs = await openMrsByAuthor(ctx.gitlab, project, ctx.me.id);
    for (const listed of mrs) {
      ctx.signal.throwIfAborted();
      const ref = formatMrRef({ project, iid: listed.iid });
      const mr = await mrDetail(ctx.gitlab, project, listed.iid);
      openMrs.set(ref, mr);
      const head = failedHeadPipeline(mr);
      if (head === null) continue;
      const failed = failedJobs(await pipelineJobs(ctx.gitlab, project, head.id));
      const lines: FailedJobLine[] = failed.map((job) => ({
        job,
        retriesUsed: ctx.store.actions.count({
          job: 'pipelines',
          action: 'retry_job',
          result: 'done',
          scope: `${head.sha}:${job.name}`,
        }),
      }));
      const names = failed.map((j) => j.name).join(', ');
      const reasons =
        failed.map((j) => `${j.name} (${j.failure_reason ?? 'no reason given'})`).join(', ') ||
        'GitLab lists no failed job';
      const ids = failed
        .map((j) => j.id)
        .sort((a, b) => a - b)
        .join(',');
      findings.push({
        ref,
        subject: failed.length > 0 ? `failed ${names}` : 'pipeline failed with no failed job listed',
        description: `Pipeline ${head.id} failed on the head commit of "${mr.title}".`,
        facts: `Pipeline ${head.id} for the head commit ${mr.sha.slice(0, 8)} failed: ${reasons}. ${head.web_url}`,
        values: {
          mr_url: mr.web_url,
          head_sha: mr.sha,
          pipeline_sha: head.sha,
          pipeline_url: head.web_url,
          repo_name: project.split('/').pop() ?? project,
          failed_jobs: describeFailedJobs(project, lines, head.id),
        },
        seen: { key: ref, value: `${mr.sha}:${head.id}:${ids || 'none'}` },
      });
    }
  }

  const refsFound = new Set(findings.map((f) => f.ref));
  for (const task of ctx.store.tasks.listOpen('pipelines')) {
    if (task.status !== 'new' || task.parent_handle !== null) continue;
    const parsed = parseMrRef(task.ref);
    if (parsed === null || !scanned.has(parsed.project)) continue;
    const reason = staleTaskReason(task, openMrs, refsFound);
    if (reason === null) continue;
    ctx.store.tasks.close(task.handle, 'done-auto', { note: reason });
    ctx.log.info(`closed stale task "${task.name}": ${reason}`);
  }

  return { findings };
};
