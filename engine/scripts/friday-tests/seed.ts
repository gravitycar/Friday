import { writeFileAtomic } from '../../src/atomic-write.js';
import { runCommandOk } from '../../src/exec.js';
import { ensureDir } from '../../src/paths.js';
import type { EngineSettingsFile } from '../../src/settings/engine-settings.js';
import path from 'node:path';
import type { FixtureApi } from './api.js';
import { FIXTURE_LABEL, MAIN_BRANCH, lastSeedPath, mrRef, projectPath } from './config.js';
import { WorkClone } from './git.js';
import { listFixtureMrs } from './manage.js';
import { PreflightError, SEMI_LINEAR_MERGE_METHOD, preflight } from './project.js';
import { SCENARIOS, type ScenarioKey, branchName, scenarioOrder, stampOf } from './scenarios.js';
import { lineOf, type SnapshotSource } from './snapshot.js';

export const WAIT_MS = 90_000;
export const POLL_MS = 2_000;
const UNSETTLED = new Set(['unchecked', 'checking', 'preparing', 'approvals_syncing']);
const RESET_TITLE = "Reset the synthetic project to Friday's copy";

export interface SeedDeps {
  api: FixtureApi;
  remote: string;
  snapshot: SnapshotSource;
  settings: () => Promise<EngineSettingsFile>;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
  run?: typeof runCommandOk;
  env?: NodeJS.ProcessEnv;
}

export interface SeededMr {
  scenario: ScenarioKey;
  ref: string;
  iid: number;
  url: string;
  branch: string;
  target: string;
  head: string;
}

export class FixtureVerifyError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`Fixture verification failed:\n- ${problems.join('\n- ')}`);
    this.name = 'FixtureVerifyError';
  }
}

interface DiffRefs {
  base_sha: string;
  start_sha: string;
  head_sha: string;
}
interface GlMr {
  iid: number;
  web_url: string;
  draft: boolean;
  has_conflicts: boolean;
  detailed_merge_status: string;
  diff_refs: DiffRefs | null;
  reviewers?: { id: number }[];
}
interface GlDiscussion {
  individual_note: boolean;
  notes: { resolvable: boolean; resolved?: boolean }[];
}

export async function syncMain(clone: WorkClone, snapshot: SnapshotSource): Promise<string | null> {
  const files = await snapshot.files();
  if (files.size === 0) throw new Error('test-project/ holds no committed files');
  await clone.checkout(MAIN_BRANCH, { create: await clone.isEmpty() });
  await clone.replaceTree(files);
  const sha = await clone.commitAll(RESET_TITLE);
  if (sha) await clone.push(MAIN_BRANCH);
  return sha;
}

function unchangedOldLine(base: string | undefined, branch: string, line: number): number | undefined {
  if (base === undefined) return undefined;
  const baseLine = base.split('\n')[line - 1];
  return baseLine !== undefined && baseLine === branch.split('\n')[line - 1] ? line : undefined;
}

interface LocalBranch {
  key: ScenarioKey;
  branch: string;
  target: string;
  head: string;
  baseTexts: Map<string, string | undefined>;
  texts: Map<string, string>;
}

export async function seed(
  keys: readonly ScenarioKey[],
  d: SeedDeps,
  opts: { keepOld?: boolean } = {},
): Promise<SeededMr[]> {
  const { me, mergeMethod } = await preflight({
    api: d.api,
    settings: d.settings,
    snapshot: d.snapshot,
    remote: d.remote,
  });
  if (mergeMethod !== SEMI_LINEAR_MERGE_METHOD) {
    throw new PreflightError([
      `The project merge method is ${mergeMethod}, expected ${SEMI_LINEAR_MERGE_METHOD}; run \`npm run fixtures -- bootstrap\` first.`,
    ]);
  }
  if (!opts.keepOld) {
    const open = await listFixtureMrs(d.api);
    if (open.length > 0) {
      throw new Error(`${open.length} fixture MRs are still open; run cleanup, or pass --keep-old`);
    }
  }

  const stamp = stampOf(d.now());
  const order = scenarioOrder(keys);
  const clone = await WorkClone.open(d.remote, d.run, d.env);
  try {
    if (await clone.isEmpty()) throw new Error('The test project is empty; run bootstrap first');
    await syncMain(clone, d.snapshot);

    const local = new Map<ScenarioKey, LocalBranch>();
    for (const key of order) {
      const scenario = SCENARIOS[key];
      const parent = scenario.base === 'main' ? undefined : local.get(scenario.base);
      const branch = branchName(key, stamp);
      await clone.checkout(branch, { create: true, from: parent?.branch ?? MAIN_BRANCH });
      const baseTexts = new Map<string, string | undefined>();
      for (const edit of scenario.branchEdits) {
        const before = await clone.readFile(edit.path);
        baseTexts.set(edit.path, before);
        await clone.writeFiles(new Map([[edit.path, edit.apply(before)]]));
      }
      const head = await clone.commitAll(scenario.title);
      if (head === null) throw new Error(`Scenario ${key} changed nothing`);
      const texts = new Map<string, string>();
      for (const thread of scenario.threads) {
        const text = await clone.readFile(thread.path);
        if (text === undefined) throw new Error(`Scenario ${key}: ${thread.path} is missing on its branch`);
        texts.set(thread.path, text);
      }
      local.set(key, { key, branch, target: parent?.branch ?? MAIN_BRANCH, head, baseTexts, texts });
    }

    const mainEdits = order.flatMap((key) => SCENARIOS[key].mainEdits);
    if (mainEdits.length > 0) {
      await clone.checkout(MAIN_BRANCH);
      for (const edit of mainEdits) {
        await clone.writeFiles(new Map([[edit.path, edit.apply(await clone.readFile(edit.path))]]));
      }
      await clone.commitAll(`Move main ahead for fixtures ${stamp}`);
    }

    for (const key of order) await clone.push((local.get(key) as LocalBranch).branch);
    if (mainEdits.length > 0) await clone.push(MAIN_BRANCH);

    const mrs: SeededMr[] = [];
    const created = new Map<ScenarioKey, GlMr>();
    for (const key of order) {
      const scenario = SCENARIOS[key];
      const lb = local.get(key) as LocalBranch;
      const mr = await d.api.send<GlMr>('POST', `${projectPath()}/merge_requests`, {
        source_branch: lb.branch,
        target_branch: lb.target,
        title: `[fixture] ${scenario.title}`,
        description: `Friday test fixture "${key}", seeded ${stamp}. Synthetic code only.`,
        labels: FIXTURE_LABEL,
        reviewer_ids: scenario.reviewerIsMike ? [me.id] : [],
        remove_source_branch: false,
      });
      if (mr === null) throw new Error(`Creating the ${key} merge request returned nothing`);
      created.set(key, mr);
      mrs.push({
        scenario: key,
        ref: mrRef(mr.iid),
        iid: mr.iid,
        url: mr.web_url,
        branch: lb.branch,
        target: lb.target,
        head: lb.head,
      });
    }

    const problems: string[] = [];
    const settled = new Map<ScenarioKey, GlMr>();
    for (const key of order) {
      const mr = created.get(key) as GlMr;
      const lb = local.get(key) as LocalBranch;
      const found = await waitForMr(d, mr.iid, lb.head);
      if (found) settled.set(key, found);
      else problems.push(`${mrRef(mr.iid)} (${key}) did not settle within ${WAIT_MS / 1000} s`);
    }

    for (const key of order) {
      const mr = settled.get(key);
      if (!mr || !mr.diff_refs) continue;
      const lb = local.get(key) as LocalBranch;
      for (const thread of SCENARIOS[key].threads) {
        const text = lb.texts.get(thread.path) as string;
        const line = lineOf(text, thread.anchor, `${key} ${thread.path}`);
        const oldLine = unchangedOldLine(lb.baseTexts.get(thread.path), text, line);
        const reply = await d.api.send<GlDiscussion>('POST', `${projectPath()}/merge_requests/${mr.iid}/discussions`, {
          body: thread.body,
          position: {
            position_type: 'text',
            base_sha: mr.diff_refs.base_sha,
            start_sha: mr.diff_refs.start_sha,
            head_sha: mr.diff_refs.head_sha,
            new_path: thread.path,
            new_line: line,
            ...(oldLine === undefined ? {} : { old_path: thread.path, old_line: oldLine }),
          },
        });
        if (!reply || reply.individual_note !== false || reply.notes[0]?.resolvable !== true) {
          problems.push(`${mrRef(mr.iid)} (${key}) ${thread.kind} thread is not a resolvable diff thread`);
        }
      }
    }

    for (const key of order) {
      if (!settled.has(key)) continue;
      problems.push(...(await verifyMr(d, key, (created.get(key) as GlMr).iid, me.id)));
    }

    const file = lastSeedPath();
    ensureDir(path.dirname(file));
    await writeFileAtomic(file, `${JSON.stringify({ stamp, mrs }, null, 2)}\n`, 0o600);
    for (const mr of mrs) d.log(`${mr.scenario}  ${mr.ref}  ${mr.url}`);

    if (problems.length > 0) throw new FixtureVerifyError(problems);
    return mrs;
  } finally {
    await clone.dispose();
  }
}

async function waitForMr(d: SeedDeps, iid: number, head: string): Promise<GlMr | null> {
  const deadline = d.now().getTime() + WAIT_MS;
  for (;;) {
    const mr = await d.api.get<GlMr>(`${projectPath()}/merge_requests/${iid}?with_merge_status_recheck=true`);
    if (mr.diff_refs && mr.diff_refs.head_sha === head && !UNSETTLED.has(mr.detailed_merge_status)) return mr;
    if (d.now().getTime() >= deadline) return null;
    await d.sleep(POLL_MS);
  }
}

async function verifyMr(d: SeedDeps, key: ScenarioKey, iid: number, meId: number): Promise<string[]> {
  const { expect } = SCENARIOS[key];
  const problems: string[] = [];
  const tag = `${mrRef(iid)} (${key})`;
  const mr = await d.api.get<GlMr>(`${projectPath()}/merge_requests/${iid}`);
  const conflicts = mr.has_conflicts || mr.detailed_merge_status === 'conflict';
  if (conflicts !== expect.conflicts) {
    problems.push(`${tag} conflict state is ${conflicts}, expected ${expect.conflicts}`);
  }
  if (expect.mergeStatus !== undefined && mr.detailed_merge_status !== expect.mergeStatus) {
    problems.push(`${tag} merge status is ${mr.detailed_merge_status}, expected ${expect.mergeStatus}`);
  }
  const isReviewer = (mr.reviewers ?? []).some((r) => r.id === meId);
  if (isReviewer !== expect.reviewerIsMike) {
    problems.push(`${tag} reviewer state is ${isReviewer}, expected ${expect.reviewerIsMike}`);
  }
  if (expect.reviewerIsMike && mr.draft !== false) problems.push(`${tag} is a draft`);
  const discussions = await d.api.getAll<GlDiscussion>(`${projectPath()}/merge_requests/${iid}/discussions`);
  const open = discussions.filter(
    (x) => !x.individual_note && x.notes[0]?.resolvable === true && x.notes.some((n) => n.resolved !== true),
  ).length;
  if (open !== expect.openThreads) problems.push(`${tag} has ${open} open threads, expected ${expect.openThreads}`);
  return problems;
}
