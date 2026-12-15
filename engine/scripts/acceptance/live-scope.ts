import fs from 'node:fs/promises';
import path from 'node:path';
import type { JobKey, JobMode, MethodName, ParamsOf, ResultOf } from '../../src/api/contract.js';
import { writeFileAtomic } from '../../src/atomic-write.js';
import { engineSettingsPath } from '../../src/paths.js';
import {
  DEFAULT_ENGINE_SETTINGS,
  parseEngineSettings,
  type EngineSettingsFile,
} from '../../src/settings/engine-settings.js';
import { FIXTURE_PROJECT } from '../friday-tests/config.js';
import { UsageError, type Session } from './session.js';

export interface JobRestore {
  enabled: boolean | null;
  mode: JobMode;
  schedule: string | null;
}

export interface RestoreRecord {
  settings: { original: string | null } | null;
  jobs: Partial<Record<JobKey, JobRestore>>;
}

export const ARMABLE_JOBS: readonly JobKey[] = ['reviews', 'mr-comments', 'rebases', 'pipelines'];
export const ARM_SCHEDULE = '*/5 * * * *';
const ENGINE_WAIT_MS = 30_000;
const ENGINE_POLL_MS = 1_000;

export interface LiveDeps {
  call: <M extends MethodName>(method: M, params: ParamsOf<M>) => Promise<ResultOf<M>>;
  restartEngine: () => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  settingsFile?: string;
  pendingFile?: string;
  assertIdle?: () => Promise<unknown>;
  save: () => Promise<void>;
}

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export function pendingRestorePath(settingsFile: string = engineSettingsPath()): string {
  return path.join(path.dirname(settingsFile), 'acceptance', 'pending-restore.json');
}

const pendingFileOf = (d: LiveDeps): string => d.pendingFile ?? pendingRestorePath(d.settingsFile);

export async function readPendingRestore(file: string = pendingRestorePath()): Promise<RestoreRecord | null> {
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  const unreadable = new UsageError(
    `The pending restore file ${file} is not readable; fix or remove it by hand. It was left as it is.`,
  );
  let parsed: RestoreRecord;
  try {
    parsed = JSON.parse(text) as RestoreRecord;
  } catch {
    throw unreadable;
  }
  if (typeof parsed !== 'object' || parsed === null || typeof parsed.jobs !== 'object' || parsed.jobs === null) {
    throw unreadable;
  }
  return parsed;
}

export async function assertNoPendingRestore(file: string = pendingRestorePath()): Promise<void> {
  if ((await readPendingRestore(file)) !== null) {
    throw new UsageError(`A live restore is pending (${file}). Run \`live disarm\` and \`live restore\` first.`);
  }
}

export async function adoptPendingRestore(s: Session, d: LiveDeps): Promise<void> {
  const pending = await readPendingRestore(pendingFileOf(d));
  if (pending !== null) s.restore = pending;
}

async function persist(s: Session, d: LiveDeps): Promise<void> {
  const file = pendingFileOf(d);
  const r = s.restore;
  if (r === null || (r.settings === null && Object.keys(r.jobs).length === 0)) {
    await fs.rm(file, { force: true });
  } else {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writeFileAtomic(file, `${JSON.stringify(r, null, 2)}\n`, 0o600);
  }
  await d.save();
}

function recordOf(s: Session): RestoreRecord {
  s.restore ??= { settings: null, jobs: {} };
  return s.restore;
}

async function readOriginal(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

async function waitForEngine(d: LiveDeps): Promise<void> {
  const sleep = d.sleep ?? pause;
  let last: unknown = null;
  for (let waited = 0; waited <= ENGINE_WAIT_MS; waited += ENGINE_POLL_MS) {
    try {
      await d.call('engine.status', {});
      return;
    } catch (e) {
      last = e;
    }
    await sleep(ENGINE_POLL_MS);
  }
  throw new Error(
    `The engine did not answer after the restart: ${last instanceof Error ? last.message : String(last)}`,
  );
}

export function scopedSettings(current: EngineSettingsFile): EngineSettingsFile {
  const repo = current.repos.find((r) => r.project === FIXTURE_PROJECT);
  if (repo === undefined) throw new UsageError(`The engine settings do not list ${FIXTURE_PROJECT}.`);
  return { ...current, repos: [repo] };
}

export function isScoped(current: EngineSettingsFile): boolean {
  return current.repos.length === 1 && current.repos[0]?.project === FIXTURE_PROJECT;
}

export async function scopeToTestProject(s: Session, d: LiveDeps): Promise<void> {
  const file = d.settingsFile ?? engineSettingsPath();
  await assertNoPendingRestore(pendingFileOf(d));
  await d.assertIdle?.();
  const record = recordOf(s);
  if (record.settings !== null)
    throw new UsageError('The engine settings are already scoped; run `live restore` first.');
  const original = await readOriginal(file);
  const current = original === null ? structuredClone(DEFAULT_ENGINE_SETTINGS) : parseEngineSettings(original);
  const next = scopedSettings(current);
  const text = `${JSON.stringify(next, null, 2)}\n`;
  parseEngineSettings(text);
  record.settings = { original };
  await persist(s, d);
  await writeFileAtomic(file, text, 0o600);
  await d.restartEngine();
  await waitForEngine(d);
}

export async function restoreScope(s: Session, d: LiveDeps): Promise<boolean> {
  const file = d.settingsFile ?? engineSettingsPath();
  await adoptPendingRestore(s, d);
  const record = s.restore;
  if (record === null || record.settings === null) return false;
  const armed = Object.keys(record.jobs);
  if (armed.length > 0) throw new UsageError(`Run \`live disarm\` first; still armed: ${armed.join(', ')}.`);
  await d.assertIdle?.();
  if (record.settings.original === null) await fs.rm(file, { force: true });
  else await writeFileAtomic(file, record.settings.original, 0o600);
  record.settings = null;
  await persist(s, d);
  await d.restartEngine();
  await waitForEngine(d);
  return true;
}

export async function armJob(s: Session, key: JobKey, d: LiveDeps, now: () => Date = () => new Date()): Promise<void> {
  if (!ARMABLE_JOBS.includes(key)) throw new UsageError(`${key} cannot be armed; choose ${ARMABLE_JOBS.join(', ')}.`);
  const file = d.settingsFile ?? engineSettingsPath();
  await adoptPendingRestore(s, d);
  const text = await readOriginal(file);
  const current = text === null ? structuredClone(DEFAULT_ENGINE_SETTINGS) : parseEngineSettings(text);
  if (s.restore?.settings == null || !isScoped(current)) {
    throw new UsageError('Run `live scope` first: live jobs may only reach the test project.');
  }
  const jobs = await d.call('jobs.list', {});
  const view = jobs.jobs.find((j) => j.key === key);
  if (view === undefined || view.settings === null)
    throw new UsageError(`The ${key} job file has a problem; fix it first.`);
  const record = recordOf(s);
  record.jobs[key] ??= { enabled: view.settings.enabled, mode: view.settings.mode, schedule: view.settings.schedule };
  await persist(s, d);
  await d.call('jobs.setField', { job: key, field: 'enabled', value: true });
  await d.call('jobs.setField', { job: key, field: 'mode', value: 'live' });
  await d.call('jobs.setField', { job: key, field: 'schedule', value: ARM_SCHEDULE });
  s.armedAt ??= now().toISOString();
  await d.save();
}

export async function disarmAll(s: Session, d: LiveDeps): Promise<void> {
  await d.call('engine.pause', {});
  await adoptPendingRestore(s, d);
  const record = s.restore;
  if (record === null) return;
  for (const key of Object.keys(record.jobs) as JobKey[]) {
    const saved = record.jobs[key];
    if (saved === undefined) continue;
    await d.call('jobs.setField', { job: key, field: 'mode', value: saved.mode });
    if (saved.schedule !== null) await d.call('jobs.setField', { job: key, field: 'schedule', value: saved.schedule });
    if (saved.enabled !== null) await d.call('jobs.setField', { job: key, field: 'enabled', value: saved.enabled });
    delete record.jobs[key];
    await persist(s, d);
  }
}

export function describeStatus(s: Session): string[] {
  const r = s.restore;
  if (r === null) return ['Nothing is changed.'];
  const lines: string[] = [];
  if (r.settings !== null) lines.push('Engine settings are limited to the test project (run `live restore` to undo).');
  for (const [key, saved] of Object.entries(r.jobs)) {
    lines.push(
      `${key} is armed (was ${saved.mode}, schedule ${saved.schedule ?? 'none'}); run \`live disarm\` to undo.`,
    );
  }
  return lines.length > 0 ? lines : ['Nothing is changed.'];
}
