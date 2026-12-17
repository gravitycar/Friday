import type { JobKey, JobMode } from '../api/contract.js';
import { parseMrRef } from '../actions/refs.js';
import { allowedPlaceholders, jobDefinition } from '../jobs/registry.js';
import type { JobFile } from '../jobs/job-file.js';
import { encodePromptValues } from '../runs/prompt.js';
import type { RepoConfig } from '../settings/engine-settings.js';
import type { Store } from '../store/index.js';
import { InvalidFindingError } from './errors.js';
import type { Finding, RecordedFinding } from './types.js';

export interface ApplyResult {
  recorded: RecordedFinding[];
  unchanged: number;
}

const SEEN_PREFIX = 'seen:';
const LIVE_SEEN = 'live ';

export function seenStored(mode: JobMode, value: string): string {
  return mode === 'live' ? LIVE_SEEN + value : value;
}

export function alreadySeen(stored: string | null | undefined, mode: JobMode, value: string): boolean {
  if (stored === undefined || stored === null) return false;
  if (stored === LIVE_SEEN + value) return true;
  return mode !== 'live' && stored === value;
}

function isDryMarker(stored: string | null | undefined): boolean {
  return typeof stored === 'string' && !stored.startsWith(LIVE_SEEN);
}

export function markSeenLive(store: Store, job: JobKey, ref: string): void {
  const key = SEEN_PREFIX + ref;
  const value = store.handled.get(job, key)?.value;
  if (typeof value === 'string' && !value.startsWith(LIVE_SEEN))
    store.handled.mark(job, key, seenStored('live', value));
}

function singleLine(text: string): boolean {
  return text !== '' && !/[\r\n]/.test(text);
}

function validate(job: JobFile, repos: readonly RepoConfig[], finding: Finding): void {
  const fail = (reason: string): never => {
    throw new InvalidFindingError(job.key, finding.ref, reason);
  };
  const ref = parseMrRef(finding.ref);
  if (ref === null) fail('the ref is not a merge request ref like group/project!12');
  else if (!repos.some((r) => r.project === ref.project)) fail(`${ref.project} is not one of the configured repos`);
  const own = new Set(jobDefinition(job.key).placeholders.map((p) => p.name));
  for (const name of Object.keys(finding.values)) {
    if (own.has(name)) continue;
    fail(
      allowedPlaceholders(jobDefinition(job.key)).has(name)
        ? `the value ${name} is filled in by Friday and cannot be set by a precheck`
        : `${name} is not a placeholder of the ${job.key} job`,
    );
  }
  if (!singleLine(finding.seen.key)) fail('seen.key must be a non-empty single line');
  if (!singleLine(finding.seen.value)) fail('seen.value must be a non-empty single line');
}

export function applyFindings(
  store: Store,
  job: JobFile,
  repos: readonly RepoConfig[],
  findings: readonly Finding[],
): ApplyResult {
  for (const finding of findings) validate(job, repos, finding);
  return store.transaction(() => {
    const recorded: RecordedFinding[] = [];
    let unchanged = 0;
    for (const finding of findings) {
      const marker = SEEN_PREFIX + finding.seen.key;
      if (alreadySeen(store.handled.get(job.key, marker)?.value, job.settings.mode, finding.seen.value)) {
        unchanged++;
        continue;
      }
      const stored = store.handled.get(job.key, marker)?.value;
      if (job.settings.mode === 'live' && isDryMarker(stored)) {
        const open = store.tasks.openFor(job.key, finding.ref);
        if (open !== undefined && open.status !== 'new') {
          unchanged++;
          continue;
        }
      }
      const { task, created } = store.tasks.recordFinding({
        job: job.key,
        ref: finding.ref,
        subject: finding.subject,
        description: finding.description,
        prompt: encodePromptValues(finding.values),
        facts: finding.facts,
      });
      store.handled.mark(job.key, marker, seenStored(job.settings.mode, finding.seen.value));
      recorded.push({ finding, task, created });
    }
    return { recorded, unchanged };
  });
}
