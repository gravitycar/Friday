import fs from 'node:fs/promises';
import path from 'node:path';
import { isMap, isScalar, type Node } from 'yaml';
import type { JobField, JobFields, JobKey, JobMode } from '../api/contract.js';
import { FrontMatterError } from './errors.js';
import { type FrontMatter, fileLine, lineOfOffset, splitFrontMatter, topLevelPairs } from './front-matter.js';
import {
  MODEL_ALIASES,
  type OptionSpec,
  type OptionValue,
  allowedPlaceholders,
  isJobKey,
  JOB_KEYS,
  jobDefinition,
} from './registry.js';
import { checkCron, checkTimezone, nextRunTimes } from './schedule.js';
import { scanTemplate } from './template.js';

export interface JobSettings extends JobFields {
  name: string;
  options: Readonly<Record<string, OptionValue>>;
}

export interface JobFile {
  key: JobKey;
  folder: string;
  file: string;
  relFile: string;
  settings: JobSettings;
  template: string;
  placeholders: readonly string[];
  text: string;
}

export interface JobFileProblem {
  file: string;
  field: string | null;
  line: number | null;
  message: string;
}

export type JobLoadResult =
  { ok: true; job: JobFile } | { ok: false; key: JobKey; relFile: string; problems: JobFileProblem[] };

export interface JobFolderScan {
  jobs: ReadonlyMap<JobKey, JobLoadResult>;
  unknown: readonly JobFileProblem[];
}

export const MAX_JOB_FILE_BYTES = 1_048_576;

const ALLOWED_FIELDS = ['name', 'enabled', 'mode', 'schedule', 'timezone', 'model', 'budget_usd', 'options'];
const PERMISSION_LIKE = new Set([
  'profile',
  'permission_mode',
  'allowed_tools',
  'disallowed_tools',
  'tools',
  'outward_actions',
  'actions',
  'commands',
  'command_lines',
  'hooks',
  'mcp_servers',
]);
const FOLDER_ENTRIES = new Set(['job.md', 'skills', 'playbooks', '.DS_Store']);

export function jobsDir(checkout: string): string {
  return path.join(checkout, 'jobs');
}

export function jobFolder(checkout: string, key: JobKey): string {
  return path.join(jobsDir(checkout), key);
}

export function relJobFile(key: JobKey): string {
  return `jobs/${key}/job.md`;
}

export function validateJobField(field: JobField | 'name', value: unknown): string | null {
  switch (field) {
    case 'name':
      return typeof value === 'string' && value.trim().length >= 1 && value.trim().length <= 40
        ? null
        : 'name must be text of 1 to 40 characters';
    case 'enabled':
      return typeof value === 'boolean' ? null : 'enabled must be true or false';
    case 'mode':
      return value === 'dry-run' || value === 'live' ? null : 'mode must be dry-run or live';
    case 'schedule': {
      if (typeof value !== 'string') return 'schedule must be a five-field cron line in quotes';
      const reason = checkCron(value);
      return reason === null ? null : `schedule: ${reason}`;
    }
    case 'timezone':
      return typeof value === 'string' ? checkTimezone(value) : 'timezone must be text, such as America/Los_Angeles';
    case 'model':
      return typeof value === 'string' && (MODEL_ALIASES as readonly string[]).includes(value)
        ? null
        : `model must be one of ${MODEL_ALIASES.join(', ')}`;
    case 'budget_usd':
      return typeof value === 'number' && Number.isFinite(value) && value > 0
        ? null
        : 'budget_usd must be a number above 0';
  }
}

function validateOption(name: string, spec: OptionSpec, value: unknown): string | null {
  if (spec.type === 'enum') {
    return typeof value === 'string' && spec.values.includes(value)
      ? null
      : `option "${name}" must be one of ${spec.values.join(', ')}`;
  }
  return typeof value === 'number' && Number.isInteger(value) && value >= spec.min && value <= spec.max
    ? null
    : `option "${name}" must be a whole number from ${spec.min} to ${spec.max}`;
}

function nodeLine(fm: FrontMatter, node: unknown): number | null {
  const offset = (node as Node | null | undefined)?.range?.[0];
  return offset === undefined ? null : fileLine(fm, offset);
}

export function parseJobFile(key: JobKey, text: string, paths: { folder: string; file: string }): JobLoadResult {
  const relFile = relJobFile(key);
  const def = jobDefinition(key);
  const problems: JobFileProblem[] = [];
  const add = (field: string | null, line: number | null, message: string): void => {
    problems.push({ file: relFile, field, line, message });
  };
  const failed = (): JobLoadResult => ({
    ok: false,
    key,
    relFile,
    problems: problems.sort((a, b) => (a.line ?? Infinity) - (b.line ?? Infinity)),
  });

  if (Buffer.byteLength(text) > MAX_JOB_FILE_BYTES) {
    add(null, null, `job.md is larger than ${MAX_JOB_FILE_BYTES} bytes`);
    return failed();
  }

  let fm: FrontMatter;
  try {
    fm = splitFrontMatter(text);
  } catch (err) {
    if (err instanceof FrontMatterError) {
      for (const p of err.problems) add(p.field, p.line, p.message);
      return failed();
    }
    throw err;
  }

  const pairs = topLevelPairs(fm);
  const values = new Map<string, unknown>();
  for (const [field, pair] of pairs) {
    const line = nodeLine(fm, pair.key);
    if (!ALLOWED_FIELDS.includes(field)) {
      const extra = PERMISSION_LIKE.has(field)
        ? " Permissions, actions and command lines are set in Friday's engine code, not in job.md."
        : '';
      add(field, line, `unknown field "${field}".${extra}`);
      continue;
    }
    const node = pair.value;
    values.set(
      field,
      isScalar(node)
        ? (node as { value: unknown }).value
        : node === null
          ? null
          : (node as { toJS: (d: unknown) => unknown }).toJS(fm.doc),
    );
  }

  const check = (field: JobField | 'name', requiredHere: boolean): void => {
    const line = nodeLine(fm, pairs.get(field)?.key);
    if (!def.scheduled && (field === 'enabled' || field === 'schedule' || field === 'timezone')) {
      if (pairs.has(field)) add(field, line, `${key} has no schedule; remove "${field}"`);
      return;
    }
    if (!pairs.has(field)) {
      if (requiredHere) add(field, null, `"${field}" is required`);
      return;
    }
    const reason = validateJobField(field, values.get(field));
    if (reason !== null) add(field, line, reason);
  };
  for (const f of ['name', 'enabled', 'mode', 'schedule', 'timezone', 'model', 'budget_usd'] as const) check(f, true);

  const options: Record<string, OptionValue> = {};
  for (const [name, spec] of Object.entries(def.options)) options[name] = spec.default;
  const optionsPair = pairs.get('options');
  if (optionsPair) {
    const node = optionsPair.value;
    if (!isMap(node)) {
      add('options', nodeLine(fm, optionsPair.key), 'options must be a map, such as {review_effort: high}');
    } else {
      for (const item of node.items) {
        const optName = isScalar(item.key) ? String(item.key.value) : '';
        const line = nodeLine(fm, item.key);
        const spec = Object.hasOwn(def.options, optName) ? def.options[optName] : undefined;
        if (!spec) {
          add('options', line, `unknown option "${optName}"`);
          continue;
        }
        const value = isScalar(item.value) ? item.value.value : undefined;
        const reason = validateOption(optName, spec, value);
        if (reason !== null) add('options', line, reason);
        else options[optName] = value as OptionValue;
      }
    }
  }

  const template = fm.body;
  if (template.trim() === '') {
    add(null, lineOfOffset(text, fm.bodyStart), 'the prompt below the front matter is empty');
  }
  const allowed = allowedPlaceholders(def);
  const scan = scanTemplate(template);
  const used: string[] = [];
  for (const use of scan.uses) {
    if (!used.includes(use.name)) used.push(use.name);
    if (!allowed.has(use.name)) {
      add(
        null,
        lineOfOffset(text, fm.bodyStart + use.offset),
        `placeholder {{${use.name}}} is not defined for this job`,
      );
    }
  }
  for (const offset of scan.malformed) {
    add(null, lineOfOffset(text, fm.bodyStart + offset), 'a "{{" here is not a valid placeholder such as {{mr_url}}');
  }

  if (problems.length > 0) return failed();

  const settings: JobSettings = {
    name: (values.get('name') as string).trim(),
    enabled: def.scheduled ? (values.get('enabled') as boolean) : null,
    mode: values.get('mode') as JobMode,
    schedule: def.scheduled ? (values.get('schedule') as string) : null,
    timezone: def.scheduled ? (values.get('timezone') as string) : null,
    model: values.get('model') as string,
    budget_usd: values.get('budget_usd') as number,
    options,
  };
  return {
    ok: true,
    job: { key, folder: paths.folder, file: paths.file, relFile, settings, template, placeholders: used, text },
  };
}

function missing(key: JobKey): JobLoadResult {
  return {
    ok: false,
    key,
    relFile: relJobFile(key),
    problems: [{ file: relJobFile(key), field: null, line: null, message: 'job.md is missing' }],
  };
}

export async function loadJob(checkout: string, key: JobKey): Promise<JobLoadResult> {
  const folder = jobFolder(checkout, key);
  const file = path.join(folder, 'job.md');
  const relFile = relJobFile(key);
  let raw: Buffer;
  try {
    const stat = await fs.stat(file);
    if (stat.size > MAX_JOB_FILE_BYTES) {
      return {
        ok: false,
        key,
        relFile,
        problems: [
          { file: relFile, field: null, line: null, message: `job.md is larger than ${MAX_JOB_FILE_BYTES} bytes` },
        ],
      };
    }
    raw = await fs.readFile(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT' || (err as NodeJS.ErrnoException).code === 'ENOTDIR') {
      return missing(key);
    }
    throw err;
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  } catch {
    return {
      ok: false,
      key,
      relFile,
      problems: [{ file: relFile, field: null, line: null, message: 'job.md is not valid UTF-8 text' }],
    };
  }
  const parsed = parseJobFile(key, text, { folder, file });
  const extras: JobFileProblem[] = [];
  for (const entry of await fs.readdir(folder)) {
    if (!FOLDER_ENTRIES.has(entry)) {
      extras.push({
        file: `jobs/${key}/${entry}`,
        field: null,
        line: null,
        message: `"${entry}" does not belong in a job folder; use skills/ or playbooks/`,
      });
    }
  }
  if (extras.length === 0) return parsed;
  return {
    ok: false,
    key,
    relFile,
    problems: [...(parsed.ok ? [] : parsed.problems), ...extras],
  };
}

export async function scanJobFolders(checkout: string): Promise<JobFolderScan> {
  const jobs = new Map<JobKey, JobLoadResult>();
  for (const key of JOB_KEYS) jobs.set(key, await loadJob(checkout, key));
  const unknown: JobFileProblem[] = [];
  let entries: import('node:fs').Dirent[] = [];
  try {
    entries = await fs.readdir(jobsDir(checkout), { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.') || isJobKey(e.name)) continue;
    unknown.push({
      file: `jobs/${e.name}`,
      field: null,
      line: null,
      message: `unknown job "${e.name}"; jobs are defined in engine code`,
    });
  }
  return { jobs, unknown };
}

export function jobNextRuns(settings: JobSettings, after: Date, count = 3): Date[] {
  if (settings.enabled !== true || settings.schedule === null || settings.timezone === null) return [];
  return nextRunTimes(settings.schedule, settings.timezone, after, count);
}
