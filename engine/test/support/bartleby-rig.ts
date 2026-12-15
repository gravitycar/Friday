import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeGitLab, fakeClient } from './fake-gitlab.js';
import { fakeClaude, fixtureLines } from './fake-claude.js';
import { FakeBartlebyRemote, type FakeBartlebyOptions } from './fake-bartleby.js';
import { REVIEWS_JOB_MD } from './job-fixtures.js';
import { testStore } from './store.js';
import type { HandbackContext, HandbackProcessor } from '../../src/bartleby/handback.js';
import { BartlebyRunLauncher } from '../../src/bartleby/launcher.js';
import { loadJob, type JobFile } from '../../src/jobs/job-file.js';
import { createLogger } from '../../src/log.js';
import { DEFAULT_ENGINE_SETTINGS } from '../../src/settings/engine-settings.js';
import type { NewTaskInput, Store, TaskRecord } from '../../src/store/index.js';
import { runGit } from '../../src/workspace/git.js';
import type { JobKey } from '../../src/api/contract.js';

const HEADER = (name: string): string => `---
name: ${name}
mode: dry-run
model: opus
budget_usd: 5
---
`;

const SCHEDULED = (name: string): string => `---
name: ${name}
enabled: true
mode: dry-run
schedule: "*/30 * * * *"
timezone: 'America/Los_Angeles'
model: opus
budget_usd: 5
---
`;

export const JOB_TEXTS: Record<string, string> = {
  'ad-hoc': `${HEADER('Ask Friday')}{{task_prompt}}\n\nSkills live in {{job_dir}}.\n`,
  reviews: REVIEWS_JOB_MD,
  'mr-comments': `${SCHEDULED('MR comments')}Handle {{mr_url}}.\n\n{{threads}}\n`,
  rebases: `${SCHEDULED('Rebases')}Rebase {{mr_url}} from {{source_branch}} onto {{target_branch}}; last seen {{last_seen_sha}}.\n`,
};

export async function makeJobsCheckout(): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-bjobs-'));
  for (const [key, text] of Object.entries(JOB_TEXTS)) {
    fs.mkdirSync(path.join(dir, 'jobs', key), { recursive: true });
    fs.writeFileSync(path.join(dir, 'jobs', key, 'job.md'), text);
  }
  const git = (args: readonly string[]): Promise<string> =>
    runGit(['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args]);
  await git(['init', '--quiet', '--initial-branch=master']);
  await git(['add', '-A']);
  await git(['commit', '--quiet', '-m', 'jobs']);
  return dir;
}

export class RecordingHandback implements HandbackProcessor {
  calls: HandbackContext[] = [];
  reported = false;
  failWith: Error | null = null;

  process(ctx: HandbackContext): Promise<{ reported: boolean }> {
    this.calls.push(ctx);
    if (this.failWith) return Promise.reject(this.failWith);
    return Promise.resolve({ reported: this.reported });
  }
}

export interface BartlebyRig {
  store: Store;
  checkout: string;
  base: string;
  remote: FakeBartlebyRemote;
  handback: RecordingHandback;
  logs: string[];
  mr: { sha: string; branch: string };
  job(key: JobKey): Promise<JobFile>;
  task(input: Partial<NewTaskInput> & { job: JobKey; ref: string }): TaskRecord;
  launcher(over?: { timeoutMs?: number }): BartlebyRunLauncher;
  request(
    task: TaskRecord,
    signal?: AbortSignal,
  ): Promise<{ task: TaskRecord; job: JobFile; isRetry: boolean; signal: AbortSignal }>;
}

export async function makeBartlebyRig(opts: FakeBartlebyOptions = {}): Promise<BartlebyRig> {
  const { store } = testStore();
  const checkout = await makeJobsCheckout();
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-brig-'));
  const logs: string[] = [];
  const log = createLogger({ name: 'test', sink: (l) => logs.push(l) });
  const mr = { sha: 'a'.repeat(40), branch: 'feat-x' };
  const fake = new FakeGitLab([
    [
      'GET merge_requests/\\d+$',
      () => ({ iid: 5, sha: mr.sha, source_branch: mr.branch, target_branch: 'master', author: { id: 1 } }),
    ],
  ]);
  const handback = new RecordingHandback();
  const remote = new FakeBartlebyRemote({ captureTo: path.join(base, 'captured'), ...opts });
  const rig: BartlebyRig = {
    store,
    checkout,
    base,
    remote,
    handback,
    logs,
    mr,
    async job(key) {
      const loaded = await loadJob(checkout, key);
      if (!loaded.ok) throw new Error(`fixture job ${key} did not load`);
      return loaded.job;
    },
    task(input) {
      return store.tasks.create({ subject: 'subject', created_by: 'mike', ...input });
    },
    launcher(over = {}) {
      return new BartlebyRunLauncher({
        store,
        remote,
        gitlab: fakeClient(fake).reader(),
        handback,
        settings: () => ({ ...DEFAULT_ENGINE_SETTINGS, checkout_path: checkout }),
        log,
        timeoutMs: over.timeoutMs,
      });
    },
    request(task, signal = new AbortController().signal) {
      return rig.job(task.job).then((job) => ({ task, job, isRetry: false, signal }));
    },
  };
  return rig;
}

export function claudeFor(
  rig: BartlebyRig,
  task: TaskRecord,
  o: { fixture?: string; hold?: boolean; exitCode?: number } = {},
): string {
  const workDir = `/srv/quickwin/work/${task.handle}`;
  const lines = fixtureLines(o.fixture ?? 'success').map((l) =>
    l
      .replaceAll('__CWD__', workDir)
      .replaceAll('friday-ad-hoc', `friday-${task.job}`)
      .replace(/"mcp_servers":\[[^\]]*\]/, '"mcp_servers":[]'),
  );
  const bin = fakeClaude(path.join(rig.base, 'bin'), {
    lines,
    exitCode: o.exitCode,
    dump: path.join(rig.base, 'dump'),
    holdUntil: o.hold ? path.join(rig.base, 'never') : undefined,
  });
  rig.remote.opts.claudeBin = bin;
  return bin;
}
