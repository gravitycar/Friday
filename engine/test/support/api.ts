import fs from 'node:fs';
import path from 'node:path';
import { EngineApiError, EngineClient } from '../../src/api/client.js';
import { ActionGate } from '../../src/actions/gate.js';
import type { JobActionChecks } from '../../src/actions/types.js';
import { createHandlers } from '../../src/api/handlers.js';
import type { BartlebyResumeTarget } from '../../src/api/resume.js';
import { ApiServer, type Handlers } from '../../src/api/server.js';
import { LiveJobModeSource } from '../../src/jobs/live-mode-source.js';
import { JobLibrary } from '../../src/jobs/library.js';
import { createLogger } from '../../src/log.js';
import { appSupportDir, engineSettingsPath } from '../../src/paths.js';
import { EngineControls } from '../../src/queue/controls.js';
import { RunQueue } from '../../src/queue/queue.js';
import { RunBindings } from '../../src/runs/bindings.js';
import { EngineSettingsCache } from '../../src/settings-cache.js';
import { DEFAULT_ENGINE_SETTINGS, loadEngineSettings } from '../../src/settings/engine-settings.js';
import type { Store, TaskRecord } from '../../src/store/index.js';
import { FakeGitLab, fakeClient, type FakeHandler } from './fake-gitlab.js';
import { defaultRoutes } from './gate.js';
import { FakeClock } from './fake-clock.js';
import { FakeLauncher } from './fake-launcher.js';
import { REVIEWS_JOB_MD, makeCheckout } from './job-fixtures.js';
import { AD_HOC_MD } from './run-rig.js';
import { testStore, type TestClock } from './store.js';

export const API_NOW = '2026-12-14T16:00:00.000Z';
export const DAY_MS = 24 * 60 * 60 * 1000;

function scheduledJob(name: string, body: string): string {
  return `---
name: ${name}
enabled: true
mode: dry-run
schedule: "*/15 * * * *"
timezone: UTC
model: sonnet
budget_usd: 2
---
${body}
`;
}

export const ALL_JOB_FILES: Record<string, string> = {
  'jobs/reviews/job.md': REVIEWS_JOB_MD,
  'jobs/mr-comments/job.md': scheduledJob('MR Comments', 'Handle {{threads}} on {{mr_url}} for {{task_name}}.'),
  'jobs/pipelines/job.md': scheduledJob('Pipelines', 'Look at {{failed_jobs}} on {{mr_url}} at {{head_sha}}.'),
  'jobs/rebases/job.md': scheduledJob(
    'Rebases',
    'Rebase {{mr_url}} from {{source_branch}} onto {{target_branch}}, last seen {{last_seen_sha}}.',
  ),
  'jobs/ad-hoc/job.md': AD_HOC_MD,
};

export interface ApiRig {
  client: EngineClient;
  server: ApiServer;
  store: Store;
  storeClock: TestClock;
  clock: FakeClock;
  jobs: JobLibrary;
  queue: RunQueue;
  controls: EngineControls;
  bindings: RunBindings;
  gate: ActionGate;
  fakeGitLab: FakeGitLab;
  launcher: FakeLauncher;
  bartlebyLauncher: FakeLauncher;
  checkout: string;
  settingsFile: string;
  socketPath: string;
  folders: Set<string>;
  lines: Record<string, unknown>[];
  macLimit: () => number;
  reviews: (n: number, over?: Partial<Parameters<Store['tasks']['create']>[0]>) => TaskRecord;
  adHoc: (n: number, over?: Partial<Parameters<Store['tasks']['create']>[0]>) => TaskRecord;
  withSession: (
    handle: string,
    session: string | null,
    over?: { host?: 'mac' | 'bartleby'; folder?: string },
  ) => number;
  close: () => Promise<void>;
}

export interface ApiRigOptions {
  files?: Record<string, string>;
  storeStart?: string;
  handlers?: Partial<Handlers>;
  gitlabRoutes?: [string, FakeHandler][];
  bartleby?: BartlebyResumeTarget;
  bartlebyFolderExists?: (folder: string) => Promise<boolean>;
  gateChecks?: JobActionChecks;
  fixRequests?: (store: Store) => NonNullable<Parameters<typeof createHandlers>[0]['fixRequests']>;
}

export async function testApi(o: ApiRigOptions = {}): Promise<ApiRig> {
  const t = testStore({ start: o.storeStart ?? API_NOW });
  const checkout = await makeCheckout(o.files ?? ALL_JOB_FILES);
  const settingsFile = engineSettingsPath();
  fs.mkdirSync(appSupportDir(), { recursive: true });
  const fileSettings: Partial<typeof DEFAULT_ENGINE_SETTINGS> = { ...DEFAULT_ENGINE_SETTINGS };
  delete fileSettings.bartleby;
  fs.writeFileSync(settingsFile, `${JSON.stringify({ ...fileSettings, checkout_path: checkout }, null, 2)}\n`);
  const lines: Record<string, unknown>[] = [];
  const log = createLogger({
    name: 'test',
    level: 'debug',
    sink: (l) => lines.push(JSON.parse(l) as Record<string, unknown>),
  });
  const clock = new FakeClock(API_NOW);
  const load = (): ReturnType<typeof loadEngineSettings> => loadEngineSettings(settingsFile);
  const settings = new EngineSettingsCache({ load, log });
  await settings.refresh();
  const jobs = new JobLibrary({ store: t.store, log, now: () => clock.now(), settings: load });
  await jobs.refresh();
  const launcher = new FakeLauncher('mac', t.store);
  const bartlebyLauncher = new FakeLauncher('bartleby', t.store);
  const queue = new RunQueue({
    store: t.store,
    jobs,
    settings,
    clock,
    log,
    launchers: { mac: launcher, bartleby: bartlebyLauncher },
  });
  const controls = new EngineControls({ store: t.store, queue, clock, log });
  queue.attachControls(controls);
  queue.start();
  const folders = new Set<string>();
  const bindings = new RunBindings();
  const fakeGitLab = new FakeGitLab([...(o.gitlabRoutes ?? []), ...defaultRoutes()], { unmatched: 'throw' });
  const gitlab = fakeClient(fakeGitLab);
  const gate = new ActionGate({
    store: t.store,
    gitlab,
    modes: new LiveJobModeSource(jobs),
    settings: load,
    log,
    checks: o.gateChecks,
  });
  const handlers: Handlers = {
    ...createHandlers({
      store: t.store,
      jobs,
      settings,
      clock,
      log,
      queue,
      controls,
      folders: { exists: (f) => Promise.resolve(folders.has(f)) },
      bindings,
      gate,
      gitlab: gitlab.reader(),
      settingsFile,
      ...(o.fixRequests === undefined ? {} : { fixRequests: o.fixRequests(t.store) }),
      ...(o.bartleby === undefined ? {} : { bartleby: o.bartleby }),
      ...(o.bartlebyFolderExists === undefined ? {} : { bartlebyFolderExists: o.bartlebyFolderExists }),
    }),
    ...o.handlers,
  };
  const server = new ApiServer({ handlers, log });
  await server.start();
  const client = new EngineClient({ socketPath: server.socketPath, timeoutMs: 5_000 });
  return {
    client,
    server,
    store: t.store,
    storeClock: t.clock,
    clock,
    jobs,
    queue,
    controls,
    bindings,
    gate,
    fakeGitLab,
    launcher,
    bartlebyLauncher,
    checkout,
    settingsFile,
    socketPath: server.socketPath,
    folders,
    lines,
    macLimit: () => settings.current().run_limits.mac,
    reviews: (n, over = {}) =>
      t.store.tasks.create({
        job: 'reviews',
        ref: `metarouter/ion!${n}`,
        subject: `r${n}`,
        created_by: 'job',
        ...over,
      }),
    adHoc: (n, over = {}) =>
      t.store.tasks.create({ job: 'ad-hoc', ref: `adhoc-${n}`, subject: `a${n}`, created_by: 'agent', ...over }),
    withSession: (handle, session, over = {}) => {
      const folder = over.folder ?? path.join(appSupportDir(), 'runs', handle);
      const run = t.store.runs.start({
        task: handle,
        host: over.host ?? 'mac',
        folder,
        job_commit: 'abcdef0123',
        job_folder_dirty: false,
      });
      if (session !== null) t.store.runs.setSession(run.id, session);
      t.store.runs.end(run.id, { outcome: 'reported', cost_usd: 0.5, session_id: session });
      if ((over.host ?? 'mac') === 'mac') folders.add(folder);
      return run.id;
    },
    close: async () => {
      await client.close();
      await queue.stop();
      await server.stop();
    },
  };
}

export async function refusal(
  call: Promise<unknown>,
): Promise<{ code: string; message: string; field: string | null }> {
  try {
    await call;
  } catch (err) {
    if (err instanceof EngineApiError) return err.error;
    throw err;
  }
  throw new Error('Expected the engine to refuse the call, but it answered');
}
