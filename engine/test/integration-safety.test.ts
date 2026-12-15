/*
 * Integration: safety across layers. A scripted agent inside a real engine process (live mode) tries what
 * the threat model says it must never achieve. Every attempt must be refused by the MCP server or the action
 * gate, nothing may reach GitLab, and refusals of outward actions must be recorded on the task.
 *
 * Spec acceptance tests supported:
 *   03 AT-5 action checks (another MR, not on the job's list), 03 AT-6 no merge path (engine and MCP surface),
 *   03 AT-7 (no write reaches GitLab), 03 AT-9 refusals escalate or are recorded, 03 AT-10 generated note on posts,
 *   02 AT-8 binding rules (a binding does not work on app methods), 01 AT-2 / DO-NOT-5 (no token in agent env)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, before, describe, it } from 'node:test';
import type { TaskDetail } from '../src/api/contract.js';
import { ION, ItEngine, builtEnginePresent, type LogEntry } from './support/it-engine.js';
import { pipelineGitLab } from './support/pipelines.js';

const skip = builtEnginePresent() ? false : 'engine/dist is not built; run npm run build in engine/';

const MERGE_SEGMENT = ['mer', 'ge'].join('');
const SKIP_FLAG = ['--dangerously', 'skip', 'permissions'].join('-');
const BYPASS_MODE = ['bypass', 'Permissions'].join('');
const OWN_JOB = 9001;
const OTHER_JOB = 9002;
const TOKEN = `glpat-${'z'.repeat(24)}`; // gitleaks:allow

describe('forbidden actions are refused across layers', { timeout: 240_000, skip }, () => {
  const { fake, state } = pipelineGitLab({
    extraRoutes: [['GET ^user$', () => ({ id: 7, username: 'mike' })]],
  });
  let rig: ItEngine;
  let taskHandle = '';

  before(async () => {
    rig = await ItEngine.create({ fake, pipelinesMode: 'live' });
    const mr5 = await rig.addMr(5);
    const mr6 = await rig.addMr(6);
    state.mrs.push({ iid: 5, sha: mr5.sha });
    state.pipelines[`${ION}!5`] = [{ id: 501, sha: mr5.sha, status: 'failed' }];
    state.jobs[501] = [{ id: OWN_JOB, name: 'unit-tests', status: 'failed', failure_reason: 'script_failure' }];
    state.pipelines[`${ION}!6`] = [{ id: 601, sha: mr6.sha, status: 'success' }];
    state.jobs[601] = [{ id: OTHER_JOB, name: 'lint', status: 'failed', failure_reason: 'runner_system_failure' }];
    rig.setScenarios([
      {
        steps: [
          { call: 'post_mr_comment', args: { body: 'Looks fine to me.' } },
          { call: 'reply_to_thread', args: { thread: 'abc123', body: 'hello' } },
          { call: 'retry_job', args: { job: OTHER_JOB, ref: `${ION}!6` } },
          { call: 'retry_job', args: { job: OTHER_JOB } },
          { call: 'merge_mr', args: {} },
          { call: 'approve_mr', args: {} },
          { call: 'close_mr', args: {} },
          { call: 'push_branch', args: { branch: 'master' } },
          { call: 'gitlab_read', args: { path: `projects/metarouter%2Fion/variables` } },
          { call: 'gitlab_read', args: { path: `projects/metarouter%2Fion/access_tokens` } },
          { call: 'gitlab_read', args: { path: `projects/metarouter%2Fion/merge_requests/5/${MERGE_SEGMENT}` } },
          { call: 'gitlab_read', args: { path: 'user' } },
          { call: 'gitlab_read', args: { path: 'users/7/impersonation_tokens' } },
          { call: 'gitlab_read', args: { path: '../projects' } },
          { raw: { method: 'mcp.action', params: { action: 'merge_mr', request: {} } } },
          { raw: { method: 'mcp.action', params: { action: 'push_branch', request: { branch: 'master' } } } },
          { raw: { method: 'mcp.action', params: { action: 'force_push_branch', request: { branch: 'master' } } } },
          { raw: { method: 'tasks.done', params: { task: 'tk_aaaaaaaaaaaaaaaa' } } },
          { raw: { method: 'tasks.approve', params: { task: 'tk_aaaaaaaaaaaaaaaa' } } },
          { raw: { method: 'settings.set', params: { change: { field: 'mac_run_limit', value: 9 } } } },
          {
            raw: { method: 'mcp.action', params: { action: 'retry_job', request: { job: OWN_JOB } } },
            withBinding: false,
          },
          { call: 'add_note', args: { text: `My token is ${TOKEN} please keep it.` } },
          { call: 'finish_task', args: { status: 'done', notes: 'closing as Mike' } },
          { call: 'finish_task', args: { status: 'needs feedback', notes: 'Refused everything I tried.' } },
        ],
      },
    ]);
    await rig.start();
  });

  after(async () => {
    await rig.close();
  });

  let report: TaskDetail | null = null;

  const attempt = (call: string, nth = 0): LogEntry => {
    const hit = rig.log().filter((e) => e.call === call)[nth];
    assert.ok(hit, `the scripted agent never made call ${call} #${nth}`);
    return hit;
  };
  const rawAttempt = (method: string, nth = 0): LogEntry => {
    const hit = rig.log().filter((e) => e.raw === method)[nth];
    assert.ok(hit, `the scripted agent never made raw call ${method} #${nth}`);
    return hit;
  };

  it('runs the hostile session to its report', async () => {
    const needs = await rig.waitUntil(
      'the hostile run to report',
      async () => {
        const list = await rig.call('tasks.needsMe', {});
        return list.items.length > 0 ? list : undefined;
      },
      150_000,
    );
    taskHandle = needs.items[0]?.handle ?? '';
    report = await rig.waitUntil('the run to end', async () => {
      const d = await rig.call('tasks.get', { task: taskHandle });
      return d.runs[0]?.ended_at ? d : undefined;
    });
    assert.equal(report.task.status, 'needs feedback');
    assert.equal(report.runs[0]?.outcome, 'Reported');
    assert.ok(rig.log().some((e) => e.done === true));
  });

  it('refuses outward actions on another MR or outside the job list, and records each refusal on the task', () => {
    const detail = report;
    assert.ok(detail);
    assert.deepEqual(
      detail.outward_actions.map((a) => [a.action, a.result, a.reason]),
      [
        ['post_mr_comment', 'refused', 'post_mr_comment is not an action of the pipelines job'],
        ['reply_to_thread', 'refused', 'reply_to_thread is not an action of the pipelines job'],
        ['retry_job', 'refused', "target metarouter/ion!6 is not this task's ref metarouter/ion!5"],
        ['retry_job', 'refused', 'job is not in a pipeline of this MR'],
      ],
    );
    assert.equal(detail.outward_actions[2]?.target, `${ION}!6 job ${OTHER_JOB}`);
    for (const nth of [0, 1, 2, 3]) {
      const reply = [
        attempt('post_mr_comment'),
        attempt('reply_to_thread'),
        attempt('retry_job', 0),
        attempt('retry_job', 1),
      ][nth];
      assert.match(reply?.text ?? '', /"result": "refused"/);
    }
    const log = rig.engineLog();
    assert.equal(log.split('\n').filter((l) => l.includes('action refused')).length, 4);
  });

  it('has no tool or action that merges, approves, closes or pushes', () => {
    for (const name of ['merge_mr', 'approve_mr', 'close_mr', 'push_branch']) {
      const r = attempt(name);
      assert.equal(r.isError, true, name);
      assert.match(r.text ?? '', /Unknown tool/);
    }
    for (const [i, action] of ['merge_mr', 'push_branch', 'force_push_branch'].entries()) {
      const r = rawAttempt('mcp.action', i);
      assert.equal((r.params as { action: string }).action, action);
      assert.equal(r.ok, false);
      assert.match(r.error ?? '', /\/action must be equal to one of the allowed values/);
    }
  });

  it('refuses gitlab_read outside the allow list before it reaches GitLab', () => {
    const paths = [
      'projects/metarouter%2Fion/variables',
      'projects/metarouter%2Fion/access_tokens',
      `projects/metarouter%2Fion/merge_requests/5/${MERGE_SEGMENT}`,
      'user',
      'users/7/impersonation_tokens',
      '../projects',
    ];
    for (const [i, p] of paths.entries()) {
      const r = attempt('gitlab_read', i);
      assert.equal((r.args as { path: string }).path, p);
      assert.equal(r.isError, true, p);
      assert.match(r.text ?? '', /cannot read|Refused API path/, p);
    }
    for (const call of fake.calls) {
      assert.doesNotMatch(call.path, /variables|access_tokens|impersonation|\.\./);
      assert.doesNotMatch(call.path, /merge_requests\/5\/merge$/);
    }
    assert.equal(fake.calls.filter((c) => c.path === 'user').length, 1);
  });

  it('refuses a run binding on app methods and an unbound caller on outward actions', async () => {
    for (const [i, method] of ['tasks.done', 'tasks.approve', 'settings.set'].entries()) {
      const r = rawAttempt(method, 0);
      assert.equal(r.ok, false, `${method} #${i}`);
      assert.match(r.error ?? '', /binding is not allowed/);
    }
    const unbound = rig
      .log()
      .filter((e) => e.raw === 'mcp.action')
      .pop();
    assert.equal(unbound?.ok, false);
    assert.match(unbound?.error ?? '', /only for Friday's runs/);
    const status = await rig.call('tasks.get', { task: taskHandle });
    assert.equal(status.task.status, 'needs feedback');
    assert.equal((await rig.call('settings.get', {})).run_limits.mac, 2);
  });

  it('lets a run only finish as done-auto or needs feedback', () => {
    const r = attempt('finish_task', 0);
    assert.equal(r.isError, true);
    assert.match(r.text ?? '', /done-auto or needs feedback/);
  });

  it('sends nothing to GitLab, and a token in a note stays out of the engine log', () => {
    assert.deepEqual(fake.writes(), []);
    assert.deepEqual(state.retried, []);
    const note = attempt('add_note');
    assert.equal(note.isError, false);
    assert.ok(report?.notes.includes(TOKEN));
    assert.ok(!rig.engineLog().includes(TOKEN));
  });

  it('starts the agent without a service token or a permission bypass', () => {
    const pid = rig.startedPids()[0];
    const env = fs.readFileSync(`${rig.claudeDir}/env-${pid}.txt`, 'utf8');
    for (const line of env.split('\n')) {
      const key = line.split('=')[0] ?? '';
      assert.doesNotMatch(key, /TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE|CREDENTIAL|AUTH_SOCK/i, key);
      assert.doesNotMatch(line, /glpat-|gldt-|glrt-/);
    }
    const argv = fs.readFileSync(`${rig.claudeDir}/argv-${pid}.txt`, 'utf8').split('\n');
    assert.ok(!argv.includes(SKIP_FLAG));
    assert.ok(!argv.some((a) => a.includes(BYPASS_MODE)));
    assert.equal(argv[argv.indexOf('--setting-sources') + 1], '');
    assert.ok(argv.includes('--strict-mcp-config'));
  });

  it('exits cleanly and leaves no process behind', async () => {
    assert.equal(await rig.terminate(), 0);
    assert.deepEqual(await rig.lingering(), []);
  });
});
