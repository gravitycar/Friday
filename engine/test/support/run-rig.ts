import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { GitLabReader } from '../../src/gitlab/client.js';
import { loadJob, type JobFile } from '../../src/jobs/job-file.js';
import { createLogger } from '../../src/log.js';
import { RunBindings } from '../../src/runs/bindings.js';
import { MacRunLauncher, type LauncherDeps } from '../../src/runs/launcher.js';
import { DEFAULT_ENGINE_SETTINGS } from '../../src/settings/engine-settings.js';
import type { Store, TaskRecord } from '../../src/store/index.js';
import { runGit } from '../../src/workspace/git.js';
import type { CloneManager } from '../../src/workspace/clones.js';
import { KeyedMutex } from '../../src/workspace/mutex.js';
import { WorkFolders } from '../../src/workspace/work-folders.js';
import { fakeClaude, type FakeClaudeOptions } from './fake-claude.js';
import { testStore } from './store.js';

export const AD_HOC_MD = `---
name: Ask Friday
mode: dry-run
model: opus
budget_usd: 5
---
{{task_prompt}}
`;

export async function makeJobCheckout(text: string = AD_HOC_MD): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-jobs-'));
  fs.mkdirSync(path.join(dir, 'jobs', 'ad-hoc'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'jobs', 'ad-hoc', 'job.md'), text);
  const git = (args: readonly string[]): Promise<string> =>
    runGit(['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args]);
  await git(['init', '--quiet', '--initial-branch=master']);
  await git(['add', '-A']);
  await git(['commit', '--quiet', '-m', 'jobs']);
  return dir;
}

export interface RunRig {
  store: Store;
  checkout: string;
  bindings: RunBindings;
  folders: WorkFolders;
  logs: string[];
  dump: string;
  job: JobFile;
  task: TaskRecord;
  launcher(claude: Omit<FakeClaudeOptions, 'dump'>, over?: Partial<LauncherDeps>): MacRunLauncher;
}

export async function makeRunRig(prompt = 'look at things'): Promise<RunRig> {
  const { store } = testStore();
  const checkout = await makeJobCheckout();
  const loaded = await loadJob(checkout, 'ad-hoc');
  if (!loaded.ok) throw new Error('fixture job did not load');
  const logs: string[] = [];
  const log = createLogger({ name: 'test', sink: (l) => logs.push(l) });
  const mutex = new KeyedMutex();
  const folders = new WorkFolders({
    clones: { mutex } as unknown as CloneManager,
    gitlab: {} as GitLabReader,
    mutex,
  });
  const bindings = new RunBindings();
  const task = store.tasks.create({ job: 'ad-hoc', ref: 'adhoc-1', subject: 'look', created_by: 'mike', prompt });
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-fake-'));
  const dump = path.join(base, 'dump');
  return {
    store,
    checkout,
    bindings,
    folders,
    logs,
    dump,
    job: loaded.job,
    task,
    launcher(claude, over = {}) {
      const claudeBin = fakeClaude(path.join(base, 'bin'), { ...claude, dump });
      return new MacRunLauncher({
        store,
        folders,
        bindings,
        log,
        settings: () => ({ ...DEFAULT_ENGINE_SETTINGS, checkout_path: checkout }),
        claudeBin,
        mcpLaunch: { command: '/bin/echo', args: [] },
        ...over,
      });
    },
  };
}
