import type { Host, JobField, JobKey, OutwardAction } from '../api/contract.js';

export type ProfileName = 'mac-reader' | 'bartleby-builder';
export type PrecheckId = 'reviews' | 'mr-comments' | 'pipelines' | 'rebases';
export type CommandLineTemplate = readonly string[];
export type OptionValue = string | number;
export type OptionSpec =
  | { type: 'enum'; values: readonly string[]; default: string }
  | { type: 'integer'; min: number; max: number; default: number };
export interface PlaceholderDef {
  name: string;
  description: string;
}
export interface HostRunSpec {
  profile: ProfileName;
  commandLines: readonly CommandLineTemplate[];
}

export interface JobDefinition {
  key: JobKey;
  scheduled: boolean;
  defaultHost: Host;
  hosts: Readonly<Partial<Record<Host, HostRunSpec>>>;
  outwardActions: readonly OutwardAction[];
  placeholders: readonly PlaceholderDef[];
  options: Readonly<Record<string, OptionSpec>>;
  precheck: PrecheckId | null;
}

export const JOB_KEYS: readonly JobKey[] = ['reviews', 'mr-comments', 'pipelines', 'rebases', 'ad-hoc'];
export const MODEL_ALIASES = ['opus', 'sonnet', 'haiku'] as const;
export type ModelAlias = (typeof MODEL_ALIASES)[number];

export const COMMON_PLACEHOLDERS: readonly PlaceholderDef[] = [
  { name: 'task_name', description: "The task's name" },
  { name: 'task_ref', description: 'The thing the task is about' },
  { name: 'mode', description: 'dry-run or live' },
  { name: 'job_dir', description: "Absolute path of the run's read-only copy of this job folder" },
];

const ALL_ACTIONS: readonly OutwardAction[] = [
  'reply_to_thread',
  'resolve_thread',
  'award_emoji',
  'post_review_note',
  'post_mr_comment',
  'retry_job',
  'rebase_mr',
  'push_branch',
  'force_push_branch',
];

const macReader: HostRunSpec = { profile: 'mac-reader', commandLines: [] };
const bartlebyBuilder: HostRunSpec = { profile: 'bartleby-builder', commandLines: [] };

function reviewScript(script: string, ...rest: string[]): CommandLineTemplate {
  return ['python3', `{{skill_dir}}/scripts/${script}`, '--repo-path', '.', '--mr', '{{mr_iid}}', ...rest];
}

const reviewsMacReader: HostRunSpec = {
  profile: 'mac-reader',
  commandLines: [
    reviewScript('review_diff.py'),
    reviewScript('codex_review.py'),
    reviewScript('codex_review.py', '--reasoning-effort', 'medium'),
    reviewScript('codex_review.py', '--reasoning-effort', 'xhigh'),
  ],
};

function def(d: JobDefinition): JobDefinition {
  return d;
}

export const JOB_REGISTRY: Readonly<Record<JobKey, JobDefinition>> = {
  reviews: def({
    key: 'reviews',
    scheduled: true,
    defaultHost: 'mac',
    hosts: { mac: reviewsMacReader },
    outwardActions: ['post_review_note', 'post_mr_comment'],
    placeholders: [
      { name: 'mr_url', description: 'Web URL of the merge request' },
      { name: 'head_sha', description: 'Head commit under review' },
      {
        name: 'last_reviewed_sha',
        description: 'Head of the last posted review when it is still an ancestor of the head, else "none"',
      },
      { name: 'base_sha', description: "Merge base the merge request's diff starts from" },
      { name: 'target_branch', description: 'Target branch' },
      {
        name: 'review_scope',
        description: '"full" for a code review with posting, "comments" to only re-judge other reviewers\' threads',
      },
      { name: 'review_commands', description: 'The exact reviewer-skill command lines, filled in at run start' },
    ],
    options: {
      review_effort: { type: 'enum', values: ['low', 'medium', 'high', 'xhigh', 'max'], default: 'high' },
    },
    precheck: 'reviews',
  }),
  'mr-comments': def({
    key: 'mr-comments',
    scheduled: true,
    defaultHost: 'mac',
    hosts: { mac: macReader, bartleby: bartlebyBuilder },
    outwardActions: ['reply_to_thread', 'resolve_thread', 'award_emoji', 'push_branch'],
    placeholders: [
      { name: 'mr_url', description: 'Web URL of the merge request' },
      { name: 'head_sha', description: 'Head commit the threads were read at' },
      { name: 'source_branch', description: 'Source branch, which the fix task commits on' },
      { name: 'target_branch', description: 'Target branch' },
      { name: 'role', description: '"sort" for the Mac run, "fix" for the Bartleby fix task' },
      { name: 'threads', description: 'The waiting threads, with their notes' },
      { name: 'thread_ids', description: 'Comma-separated ids of the threads this task may act on' },
      { name: 'fix_plan', description: 'The fixes the fix task makes, or "none"' },
    ],
    options: {},
    precheck: 'mr-comments',
  }),
  pipelines: def({
    key: 'pipelines',
    scheduled: true,
    defaultHost: 'mac',
    hosts: { mac: macReader },
    outwardActions: ['retry_job'],
    placeholders: [
      { name: 'mr_url', description: 'Web URL of the merge request' },
      { name: 'head_sha', description: "The merge request's head commit" },
      {
        name: 'pipeline_sha',
        description: 'Commit the failed pipeline ran on; a merge commit for a merged-results pipeline',
      },
      { name: 'pipeline_url', description: 'Web URL of the failed pipeline' },
      { name: 'repo_name', description: 'Last part of the project path, which names the playbook' },
      {
        name: 'failed_jobs',
        description: 'One block per failed job: name, stage, id, failure reason, retries used, log path',
      },
    ],
    options: { retry_limit: { type: 'integer', min: 0, max: 2, default: 2 } },
    precheck: 'pipelines',
  }),
  rebases: def({
    key: 'rebases',
    scheduled: true,
    defaultHost: 'bartleby',
    hosts: { bartleby: bartlebyBuilder },
    outwardActions: ['rebase_mr', 'force_push_branch'],
    placeholders: [
      { name: 'mr_url', description: 'The merge request URL' },
      { name: 'source_branch', description: "The merge request's source branch" },
      { name: 'target_branch', description: "The merge request's target branch" },
      { name: 'last_seen_sha', description: 'The target branch commit last seen' },
    ],
    options: {},
    precheck: 'rebases',
  }),
  'ad-hoc': def({
    key: 'ad-hoc',
    scheduled: false,
    defaultHost: 'mac',
    hosts: { mac: macReader, bartleby: bartlebyBuilder },
    outwardActions: ALL_ACTIONS,
    placeholders: [{ name: 'task_prompt', description: "The task's prompt" }],
    options: {},
    precheck: null,
  }),
};

export const SCHEDULED_FIELDS: readonly JobField[] = ['enabled', 'mode', 'schedule', 'timezone', 'model', 'budget_usd'];
export const UNSCHEDULED_FIELDS: readonly JobField[] = ['mode', 'model', 'budget_usd'];

export function isJobKey(s: string): s is JobKey {
  return (JOB_KEYS as readonly string[]).includes(s);
}

export function jobDefinition(key: JobKey): JobDefinition {
  return JOB_REGISTRY[key];
}

export function allowedPlaceholders(d: JobDefinition): ReadonlySet<string> {
  return new Set([
    ...COMMON_PLACEHOLDERS.map((p) => p.name),
    ...d.placeholders.map((p) => p.name),
    ...Object.keys(d.options),
  ]);
}

export function editableFields(d: JobDefinition): readonly JobField[] {
  return d.scheduled ? SCHEDULED_FIELDS : UNSCHEDULED_FIELDS;
}
