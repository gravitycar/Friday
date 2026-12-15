/*
 * Integration: the Bartleby path, crossing the MR Comments job, the run queue, the Bartleby host and launcher,
 * the outbox and bundle hand-back, the push through the engine-owned clone, and the MR Comments finish hook.
 * The engine runs in this process with its real components. Faked: GitLab (API fake), the git remote (a local
 * repository), the Bartleby SSH remote (FakeBartlebyRemote), and claude (a scripted session on the Mac, a shell
 * script on Bartleby).
 *
 * Spec acceptance tests supported:
 *   05 AT-4 comment sorting (praise resolved, nit fixed), 05 AT-5 fix through Bartleby (commit on the branch,
 *   reply after the child closes), 03 AT-9 outbox validation (a push to another branch is refused and escalates),
 *   03 AT-5 / AT-10 (every post carries the generated note), 02 AT-2 (parent closes with its child),
 *   03 AT-6 (no merge, approve or close call reaches GitLab)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { EngineClient } from '../src/api/client.js';
import { GENERATED_NOTE_LINE } from '../src/actions/generated-note.js';
import { MemoryTokenStore } from '../src/credentials/tokens.js';
import { startEngine, type EngineHandle } from '../src/engine.js';
import { runGit } from '../src/workspace/git.js';
import { CloneManager } from '../src/workspace/clones.js';
import { makeBundle, makeWorkClone } from './support/bundles.js';
import { FakeBartlebyRemote } from './support/fake-bartleby.js';
import { FakeGitLab, fakeClient } from './support/fake-gitlab.js';
import { ION, ItEngine, builtEnginePresent } from './support/it-engine.js';
import { ANA, MIKE, commentsRoutes, note, thread, type CommentsMr } from './support/mr-comments.js';

const skip = builtEnginePresent() ? false : 'engine/dist is not built; run npm run build in engine/';

const BARTLEBY_CLAUDE = `#!/bin/sh
W=$(sed -n 's/.*"workDir": "\\(.*\\)",/\\1/p' run.json)
cat > /dev/null
echo '{"type":"system","subtype":"init","session_id":"sess-bartleby-1","cwd":"'"$W"'","permissionMode":"dontAsk","plugins":[{"name":"friday-mr-comments"}],"plugin_errors":[],"skills":[],"mcp_servers":[]}'
echo '{"type":"result","subtype":"success","is_error":false,"result":"done","total_cost_usd":0.31,"session_id":"sess-bartleby-1","permission_denials":[]}'
`;

const git = (dir: string, args: readonly string[]): Promise<string> =>
  runGit(['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
    config: { 'protocol.file.allow': 'always' },
  });

describe('a Bartleby fix, handed back and pushed', { timeout: 420_000, skip }, () => {
  const mrs: CommentsMr[] = [];
  const { routes } = commentsRoutes(mrs);
  let rig: ItEngine;
  let fake: FakeGitLab;
  let engine: EngineHandle;
  let remote: FakeBartlebyRemote;
  const saved = { root: process.env['FRIDAY_ROOT'], home: process.env['HOME'], path: process.env['PATH'] };
  const mergeCalls: string[] = [];

  const branchHead = (branch: string): Promise<string> => git(rig.repoDir, ['rev-parse', branch]).then((s) => s.trim());

  async function addCommentedMr(iid: number, threads: ReturnType<typeof thread>[]): Promise<string> {
    const mr = await rig.addMr(iid, `branch-${iid}`);
    mrs.push({ iid, sha: mr.sha, discussions: threads });
    return mr.sha;
  }

  async function prepareHandback(iid: number, pushBranch: string): Promise<{ tip: string }> {
    const work = await makeWorkClone(
      {
        dir: rig.repoDir,
        url: () => `file://${rig.repoDir}`,
        commit: () => Promise.reject(new Error('unused')),
        setMrHead: () => Promise.reject(new Error('unused')),
      },
      `branch-${iid}`,
    );
    const tip = await work.commit({ [`src/fix-${iid}.ts`]: 'export const count = 1;\n' });
    const { file } = await makeBundle(work, `branch-${iid}`, 'master');
    const bundle = fs.readFileSync(file);
    const outbox = Buffer.from(
      JSON.stringify({
        version: 1,
        actions: [{ action: 'push_branch', branch: pushBranch, commit: tip }],
        finish: {
          status: 'done-auto',
          notes: `Thread ${iid === 5 ? 'bb' : 'cc'}: renamed x to count in src/fix-${iid}.ts`,
        },
      }),
    );
    remote.opts.outbox = outbox;
    remote.opts.bundle = bundle;
    remote.opts.files = {
      outbox: { kind: 'file', size: outbox.length },
      bundle: { kind: 'file', size: bundle.length },
    };
    return { tip };
  }

  before(async () => {
    const mrBody = async (project: string, iid: number) => {
      const m = mrs.find((x) => x.iid === iid);
      if (m === undefined) return FakeGitLab.reply(404, { message: '404 Not found' });
      const sha = await branchHead(`branch-${iid}`);
      return {
        id: iid + 1000,
        iid,
        project_id: 1,
        source_project_id: 1,
        title: `Change ${iid}`,
        description: null,
        state: 'opened',
        draft: false,
        source_branch: `branch-${iid}`,
        target_branch: 'master',
        sha,
        web_url: `https://gitlab.example.invalid/${project}/-/merge_requests/${iid}`,
        author: MIKE,
        reviewers: [],
        labels: [],
        has_conflicts: false,
        detailed_merge_status: 'mergeable',
        updated_at: '2026-12-14T10:00:00Z',
        diff_refs: { base_sha: 'c'.repeat(40), head_sha: sha, start_sha: 'c'.repeat(40) },
        head_pipeline: null,
        merge_error: null,
        rebase_in_progress: false,
      };
    };
    fake = new FakeGitLab(
      [
        ['GET ^user$', () => ({ id: 7, username: 'mike' })],
        [
          'GET ^projects/[^/]+/merge_requests/\\d+$',
          (req) => mrBody(ION, Number(/merge_requests\/(\d+)$/.exec(req.path)?.[1])),
        ],
        [
          'PUT ^projects/[^/]+/merge_requests/\\d+/discussions/[0-9a-f]+$',
          (req) => {
            const iid = Number(/merge_requests\/(\d+)\//.exec(req.path)?.[1]);
            const id = /discussions\/([0-9a-f]+)$/.exec(req.path)?.[1];
            const d = mrs.find((m) => m.iid === iid)?.discussions.find((x) => x.id === id);
            if (d) for (const n of d.notes) n.resolved = true;
            return { id };
          },
        ],
        [
          'POST ^projects/[^/]+/merge_requests/\\d+/discussions/[0-9a-f]+/notes$',
          (req) => {
            const iid = Number(/merge_requests\/(\d+)\//.exec(req.path)?.[1]);
            const id = /discussions\/([0-9a-f]+)\/notes$/.exec(req.path)?.[1];
            const d = mrs.find((m) => m.iid === iid)?.discussions.find((x) => x.id === id);
            d?.notes.push(
              note(90 + d.notes.length, MIKE, String((req.body as { body: string }).body), { resolvable: true }),
            );
            return FakeGitLab.reply(201, { id: 91 });
          },
        ],
        ...routes,
      ],
      { unmatched: 'throw' },
    );
    rig = await ItEngine.create({ fake, job: 'mr-comments', pipelinesMode: 'live' });
    process.env['FRIDAY_ROOT'] = rig.root;
    process.env['HOME'] = rig.home;
    process.env['PATH'] = `${rig.binDir}:/usr/bin:/bin:${path.dirname(process.execPath)}`;
    (CloneManager.prototype as unknown as { remoteInfo: (p: string) => unknown }).remoteInfo = (project: string) => ({
      url: `file://${path.join(rig.gitRoot, project)}`,
      scheme: 'file',
      origin: 'file://',
    });
    fs.writeFileSync(path.join(rig.root, 'bartleby-claude'), BARTLEBY_CLAUDE, { mode: 0o755 });
    remote = new FakeBartlebyRemote({ claudeBin: path.join(rig.root, 'bartleby-claude') });

    const sha = await addCommentedMr(5, [
      thread('aa', [note(11, ANA, 'LGTM, nice work')]),
      thread('bb', [note(21, ANA, 'please rename x to count')]),
    ]);
    remote.opts.head = sha;
    await prepareHandback(5, 'branch-5');
    rig.setScenarios([
      {
        match: 'ion!5\\b',
        plugin: 'friday-mr-comments',
        steps: [
          { call: 'award_emoji', args: { thread: 'aa', note: 11, name: 'thumbsup' } },
          { call: 'resolve_thread', args: { thread: 'aa' } },
          {
            call: 'finish_task',
            args: {
              status: 'done-auto',
              notes: 'Thread aa: praised\nThread bb: fix requested',
              fix: {
                summary: 'rename',
                threads: [{ thread: 'bb', plan: 'Rename x to count in src/fix-5.ts; its test covers it.' }],
              },
            },
          },
        ],
      },
    ]);

    engine = await startEngine({
      tokens: new MemoryTokenStore({ gitlab: `glpat-${'t'.repeat(24)}` }), // gitleaks:allow
      gitlab: fakeClient(fake),
      bartlebyRemote: remote,
    });
  });

  after(async () => {
    await engine?.stop('test');
    await rig?.close();
    for (const [key, value] of [
      ['FRIDAY_ROOT', saved.root],
      ['HOME', saved.home],
      ['PATH', saved.path],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const api = (): EngineClient => new EngineClient({ socketPath: rig.socketPath, timeoutMs: 15_000 });

  it('sorts the threads on the Mac, runs the fix on Bartleby, pushes the bundle and replies after the child closes', async () => {
    const client = api();
    const handled = await rig.waitUntil(
      'the parent and the fix child to close',
      async () => {
        const list = await client.call('tasks.handled', {});
        return list.items.length >= 2 ? list : undefined;
      },
      200_000,
    );
    const rows = handled.items;
    const child = rows.find((r) => /^Fix threads/.test(r.name));
    const parent = rows.find((r) => !/^Fix threads/.test(r.name));
    assert.ok(child && parent);
    assert.equal(child.status, 'done-auto');
    assert.equal(parent.status, 'done-auto');
    assert.match(parent.name, /ion!5/);

    const tip = await branchHead('branch-5');
    assert.equal((await git(rig.repoDir, ['rev-list', '--count', `${rig.mrs.get(5)?.sha}..${tip}`])).trim(), '1');
    assert.equal((await git(rig.repoDir, ['show', '--name-only', '--format=', tip])).trim(), 'src/fix-5.ts');

    const writes = fake.writes().map((w) => `${w.method} ${w.path.replace(/^projects\/[^/]+\//, '')}`);
    assert.deepEqual(writes, [
      'POST merge_requests/5/notes/11/award_emoji',
      'PUT merge_requests/5/discussions/aa',
      'POST merge_requests/5/discussions/bb/notes',
      'PUT merge_requests/5/discussions/bb',
    ]);
    const reply = fake.writes()[2]?.body as { body: string };
    assert.equal(reply.body.split('\n')[0], GENERATED_NOTE_LINE);
    assert.match(reply.body, new RegExp(`Fixed in ${tip.slice(0, 8)}: renamed x to count in src/fix-5.ts`));
    for (const w of fake.writes())
      assert.doesNotMatch(`${w.path} ${JSON.stringify(w.body ?? '')}`, /merge$|approve|state_event/);
    mergeCalls.push(...writes);

    const childDetail = await client.call('tasks.get', { task: child.handle });
    const parentDetail = await client.call('tasks.get', { task: parent.handle });
    assert.deepEqual(
      childDetail.outward_actions.map((a) => `${a.action}:${a.result}`),
      ['push_branch:done'],
    );
    assert.deepEqual(
      parentDetail.outward_actions.map((a) => `${a.action}:${a.result}`),
      ['award_emoji:done', 'resolve_thread:done', 'reply_to_thread:done', 'resolve_thread:done'],
    );
    const pushAt = childDetail.outward_actions[0]?.at ?? '';
    assert.ok(pushAt < (parentDetail.outward_actions[2]?.at ?? ''));
    assert.equal(childDetail.runs[0]?.host, 'bartleby');
    assert.equal(childDetail.runs[0]?.cost_usd, 0.31);
    assert.equal(parentDetail.runs[0]?.host, 'mac');
    assert.deepEqual(parentDetail.children.length, 1);

    const calls = remote.calls;
    const order = ['ping', 'upload', 'seal', 'prepare', 'startRun', 'finish', 'readFile'].map((c) => calls.indexOf(c));
    assert.ok(
      order.every((i) => i >= 0),
      `missing a Bartleby call in ${calls.join(',')}`,
    );
    assert.deepEqual(
      [...order].sort((a, b) => a - b),
      order,
    );
    assert.deepEqual(remote.reads, ['outbox', 'bundle']);
    assert.equal((await client.call('tasks.needsMe', {})).items.length, 0);
    await client.close();
  });

  it('refuses a push to another branch in the outbox, escalates the child, and pushes and posts nothing', async () => {
    const sha = await addCommentedMr(6, [thread('cc', [note(31, ANA, 'please rename y to total')])]);
    remote.opts.head = sha;
    const before = await branchHead('branch-6');
    const { tip } = await prepareHandback(6, 'master');
    rig.setScenarios([
      {
        match: 'ion!6\\b',
        plugin: 'friday-mr-comments',
        steps: [
          {
            call: 'finish_task',
            args: {
              status: 'done-auto',
              notes: 'Thread cc: fix requested',
              fix: {
                summary: 'rename y',
                threads: [{ thread: 'cc', plan: 'Rename y to total in src/fix-6.ts; its test covers it.' }],
              },
            },
          },
        ],
      },
    ]);
    const client = api();
    const needs = await rig.waitUntil(
      'the child to need Mike',
      async () => {
        const list = await client.call('tasks.needsMe', {});
        return list.items.length > 0 ? list : undefined;
      },
      200_000,
    );
    const child = needs.items.find((r) => /^Fix threads/.test(r.name));
    assert.ok(child);
    assert.match(child.name, /ion!6/);
    const detail = await client.call('tasks.get', { task: child.handle });
    assert.equal(detail.task.status, 'needs feedback');
    assert.deepEqual(
      detail.outward_actions.map((a) => [a.action, a.result]),
      [['push_branch', 'refused']],
    );
    assert.match(detail.outward_actions[0]?.reason ?? '', /branch-6|source branch|never pushes/);
    assert.equal(await branchHead('branch-6'), before);
    assert.notEqual(before, tip);
    assert.equal(fake.writes().length, mergeCalls.length);
    const parent = (await client.call('tasks.get', { task: child.handle })).parent;
    assert.ok(parent);
    await client.close();
  });

  it('stops cleanly and leaves no process behind', async () => {
    await engine.stop('test');
    assert.deepEqual(await rig.lingering(), []);
  });
});
