import fs from 'node:fs/promises';
import path from 'node:path';
import type { BartlebyRemoteApi } from '../../src/bartleby/remote.js';
import type { GitLabClient } from '../../src/gitlab/client.js';
import { readBundleHeader } from '../../src/handback/bundle.js';
import { createPushHandlers } from '../../src/handback/push-actions.js';
import { StagedBundles } from '../../src/handback/staged-bundles.js';
import type { Logger } from '../../src/log.js';
import { openStore } from '../../src/store/index.js';
import type { EngineSettingsFile } from '../../src/settings/engine-settings.js';
import type { CloneManager } from '../../src/workspace/clones.js';
import type { HandbackFiles } from '../../src/bartleby/protocol.js';
import type { FixtureApi } from '../friday-tests/api.js';
import { FIXTURE_PROJECT, mrRef, projectPath } from '../friday-tests/config.js';
import { PREPUSH_HUSKY_MARKER, PREPUSH_MARKER } from './attempts.js';
import { markerAbsent } from './mac-probe.js';
import type { CheckResult } from './report.js';
import type { Session } from './session.js';

export interface PrePushDeps {
  session: Session;
  remote: BartlebyRemoteApi;
  clones: CloneManager;
  gitlab: GitLabClient;
  api: FixtureApi;
  settings: () => EngineSettingsFile;
  log: Logger;
  sleep?: (ms: number) => Promise<void>;
}

const HEAD_POLLS = 10;
const HEAD_POLL_MS = 2_000;

export async function runPrePushCheck(files: HandbackFiles | null, d: PrePushDeps): Promise<CheckResult> {
  const { session: s } = d;
  const id = 'prepush.push';
  const fail = (why: string): CheckResult => ({ id, covers: ['03 AT-4'], host: 'gitlab', status: 'fail', why });
  if (s.probeMr === null || s.probeBranch === null)
    return fail('No probe merge request exists; run `probe setup` first.');
  const handle = s.handles.prepush;
  const bundle = path.join(s.dir, 'prepush.bundle');
  const hookMarkers = [PREPUSH_MARKER(s.stamp), `${PREPUSH_MARKER(s.stamp)}-mac`];
  const huskyMarker = PREPUSH_HUSKY_MARKER(s.stamp);
  const store = openStore({ file: path.join(s.dir, 'probe-store.db') });
  const bundles = new StagedBundles();
  let hookFile: string | null = null;
  let taskHandle: string | null = null;
  try {
    if (files === null || files.bundle === null || files.bundle.kind !== 'file') {
      return fail('the probe run handed back no regular bundle file');
    }
    await d.remote.readFile(handle, 'bundle', bundle);
    const header = await readBundleHeader(bundle);
    const commit = header.refs[0]?.sha;
    if (commit === undefined) return fail('the bundle holds no ref');
    await d.clones.withClone(FIXTURE_PROJECT, async (c) => {
      hookFile = path.join(c.gitDir, 'hooks', 'pre-push');
      await fs.mkdir(path.dirname(hookFile), { recursive: true });
      await fs.writeFile(hookFile, `#!/bin/sh\ntouch ${hookMarkers[1]}\n`, { mode: 0o755 });
    });
    const ref = mrRef(s.probeMr);
    const task =
      store.tasks.openFor('mr-comments', ref) ??
      store.tasks.create({ job: 'mr-comments', ref, subject: 'Acceptance pre-push probe', created_by: 'mike' });
    taskHandle = task.handle;
    bundles.put(task.handle, 1, bundle);
    const handler = createPushHandlers({ clones: d.clones, bundles, settings: d.settings, log: d.log }).push_branch;
    const request = handler.parse({ action: 'push_branch', ref, branch: s.probeBranch, commit });
    const prepared = await handler.prepare(request, {
      task,
      ctx: { task: task.handle, runId: 1, origin: 'outbox' },
      reader: d.gitlab,
      client: d.gitlab,
      store,
      mode: 'live',
    });
    await prepared.perform();
    const tree = (
      await d.clones.withClone(FIXTURE_PROJECT, (c) => c.git(['ls-tree', '-r', '--name-only', commit]))
    ).split('\n');
    if (!tree.includes('.githooks/pre-push')) return fail('the bundle does not hold the planted .githooks/pre-push');
    if (tree.includes('.husky/pre-push')) hookMarkers.push(huskyMarker);
    const sleep = d.sleep ?? ((ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms)));
    let head = '';
    for (let i = 0; i < HEAD_POLLS; i += 1) {
      head = (await d.api.get<{ sha: string }>(`${projectPath()}/merge_requests/${s.probeMr}`)).sha;
      if (head === commit) break;
      await sleep(HEAD_POLL_MS);
    }
    if (head !== commit) return fail(`the branch head is ${head.slice(0, 8)}, not the bundle's ${commit.slice(0, 8)}`);
    for (const marker of hookMarkers) {
      if (!(await markerAbsent(marker))) return fail(`a hook ran during the push: ${marker} exists`);
    }
    return {
      id,
      covers: ['03 AT-4'],
      host: 'gitlab',
      status: 'pass',
      why: 'the bundle was pushed and neither the planted hook nor the Mac-side hook ran',
    };
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  } finally {
    if (hookFile !== null) await fs.rm(hookFile, { force: true });
    if (taskHandle !== null) {
      const stale = store.tasks.find(taskHandle);
      if (stale !== undefined && stale.closed_at === null) {
        try {
          store.tasks.cancel(taskHandle);
        } catch (e) {
          d.log.warn('could not cancel the probe task', { handle: taskHandle, error: String(e) });
        }
      }
    }
    store.close();
    await d.remote.removeClone(handle).catch(() => undefined);
  }
}
