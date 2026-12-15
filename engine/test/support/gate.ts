import type { JobKey, JobMode } from '../../src/api/contract.js';
import { ActionGate } from '../../src/actions/gate.js';
import { StaticModeSource, type ModeSource } from '../../src/actions/mode-source.js';
import type { ActionHandler, JobActionChecks } from '../../src/actions/types.js';
import { DEFAULT_ENGINE_SETTINGS } from '../../src/settings/engine-settings.js';
import { FakeGitLab, fakeClient, type FakeHandler } from './fake-gitlab.js';
import { testStore } from './store.js';

export const DEFAULT_REF = 'metarouter/ion!4657';
export const HEAD_SHA = 'a'.repeat(40);

const P = 'projects/metarouter%2Fion';
const MR = `${P}/merge_requests/4657`;

function discussionBody(): unknown {
  const user = { id: 1, username: 'u' };
  const note = (id: number) => ({
    id,
    type: 'DiffNote',
    body: 'b',
    author: user,
    created_at: 'x',
    updated_at: 'x',
    system: false,
    resolvable: true,
  });
  return { id: 'd1', individual_note: false, notes: [note(11), note(12)] };
}

export function defaultRoutes(): [string, FakeHandler][] {
  const user = { id: 1, username: 'u' };
  const mr = {
    id: 1,
    iid: 4657,
    project_id: 1,
    title: 't',
    state: 'opened',
    sha: HEAD_SHA,
    source_branch: 's',
    target_branch: 'master',
    author: user,
    diff_refs: { base_sha: 'b'.repeat(40), head_sha: HEAD_SHA, start_sha: 'c'.repeat(40) },
    rebase_in_progress: false,
  };
  return [
    ['GET ^' + MR + '$', () => mr],
    ['GET ^' + MR + '/pipelines$', () => [{ id: 500 }]],
    ['GET ^' + MR + '/discussions/d1$', discussionBody],
    ['GET ^' + MR + '/notes/11$', () => ({ id: 11 })],
    [
      'GET ^' + P + '/jobs/88$',
      () => ({ id: 88, name: 'unit', status: 'failed', pipeline: { id: 500, sha: HEAD_SHA, ref: 'r' } }),
    ],
    ['POST ^' + MR + '/discussions/d1/notes$', () => FakeGitLab.reply(201, { id: 91 })],
    ['PUT ^' + MR + '/discussions/d1$', () => ({ id: 'd1' })],
    ['POST ^' + MR + '/notes/\\d+/award_emoji$', () => FakeGitLab.reply(201, { id: 5 })],
    ['POST ^' + MR + '/discussions$', () => FakeGitLab.reply(201, { id: 'd9' })],
    ['POST ^' + MR + '/notes$', () => FakeGitLab.reply(201, { id: 92 })],
    ['POST ^' + P + '/jobs/\\d+/retry$', () => FakeGitLab.reply(201, { id: 89 })],
    ['PUT ^' + MR + '/rebase$', () => FakeGitLab.reply(202, {})],
  ];
}

export function testGate(
  opts: {
    modes?: Partial<Record<JobKey, JobMode>>;
    routes?: [string, FakeHandler][];
    checks?: JobActionChecks;
    modeSource?: ModeSource;
    handlers?: Partial<Record<'push_branch' | 'force_push_branch', ActionHandler>>;
  } = {},
) {
  const { store } = testStore();
  const fake = new FakeGitLab([...(opts.routes ?? []), ...defaultRoutes()], { unmatched: 'throw' });
  const client = fakeClient(fake);
  const modes = new StaticModeSource({
    reviews: 'live',
    'mr-comments': 'live',
    pipelines: 'live',
    rebases: 'live',
    'ad-hoc': 'live',
    ...opts.modes,
  });
  const gate = new ActionGate({
    store,
    gitlab: client,
    modes: opts.modeSource ?? modes,
    handlers: opts.handlers,
    settings: () => Promise.resolve(structuredClone(DEFAULT_ENGINE_SETTINGS)),
    checks: opts.checks,
  });
  const task = (job: JobKey, ref: string = DEFAULT_REF, extra: { approved?: boolean; prompt?: string } = {}) => {
    const created = store.tasks.create({
      job,
      ref,
      subject: 'test',
      created_by: 'mike',
      ...(extra.prompt === undefined ? {} : { prompt: extra.prompt }),
    });
    const run = store.runs.start({
      task: created.handle,
      host: 'mac',
      folder: '/tmp/x',
      job_commit: 'abcdef1',
      job_folder_dirty: false,
    });
    return { handle: created.handle, runId: run.id };
  };
  return { gate, store, fake, modes, task };
}
