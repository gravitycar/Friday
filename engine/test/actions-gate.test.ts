import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { JobModeUnavailableError, MalformedActionRequestError } from '../src/actions/errors.js';
import type { ModeSource } from '../src/actions/mode-source.js';
import type { ActionHandler } from '../src/actions/types.js';
import { TaskNotFoundError } from '../src/store/index.js';
import { FakeGitLab } from './support/fake-gitlab.js';
import { DEFAULT_REF, testGate } from './support/gate.js';
import { restoreRoot } from './support/temp-root.js';

type Harness = ReturnType<typeof testGate>;

function agent(t: { handle: string; runId: number }) {
  return { task: t.handle, runId: t.runId, origin: 'agent' as const };
}

async function refusedWith(h: Harness, t: { handle: string; runId: number }, raw: unknown, reason: RegExp) {
  const out = await h.gate.request(agent(t), raw);
  assert.equal(out.result, 'refused');
  assert.match(out.reason ?? '', reason);
  assert.equal(h.fake.writes().length, 0);
  return out;
}

describe('action gate checks', () => {
  afterEach(() => restoreRoot());

  it('refuses a request for another merge request and logs it', async () => {
    const h = testGate();
    const t = h.task('ad-hoc');
    const out = await refusedWith(
      h,
      t,
      { action: 'post_mr_comment', ref: 'metarouter/roost!12', body: 'LGTM' },
      /metarouter\/roost!12.*metarouter\/ion!4657/,
    );
    assert.equal(out.detail, null);
    const rows = h.store.actions.forTask(t.handle);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.result, 'refused');
    assert.match(rows[0]?.reason ?? '', /metarouter\/roost!12/);
  });

  it('refuses an action that is not on the job list and logs it', async () => {
    const h = testGate();
    const t = h.task('reviews');
    await refusedWith(h, t, { action: 'retry_job', ref: DEFAULT_REF, job: 88 }, /not an action of the reviews job/);
    assert.equal(h.store.actions.forTask(t.handle)[0]?.action, 'retry_job');
  });

  it('lets an ad-hoc task use its own action list', async () => {
    const h = testGate();
    const t = h.task('ad-hoc');
    const out = await h.gate.request(agent(t), { action: 'post_mr_comment', ref: DEFAULT_REF, body: 'hi' });
    assert.equal(out.result, 'done');
  });

  it('refuses a force push outside a rebase task', async () => {
    const h = testGate();
    const t = h.task('ad-hoc');
    await refusedWith(h, t, { action: 'force_push_branch', ref: DEFAULT_REF }, /only for rebase tasks/);
  });

  it('refuses a push action with no handler registered', async () => {
    const h = testGate();
    const t = h.task('rebases');
    await refusedWith(h, t, { action: 'force_push_branch', ref: DEFAULT_REF }, /is not available/);
  });

  it('runs a registered push handler', async () => {
    const calls: string[] = [];
    const handler: ActionHandler = {
      action: 'push_branch',
      parse: (raw) => ({ action: 'push_branch', ref: String(raw['ref']) }),
      target: (req) => req.ref,
      prepare: () => {
        calls.push('prepare');
        return Promise.resolve({
          target: DEFAULT_REF,
          scope: null,
          detail: null,
          perform: () => {
            calls.push('perform');
            return Promise.resolve({ pushed: true });
          },
        });
      },
    };
    const h = testGate({ handlers: { push_branch: handler } });
    const t = h.task('mr-comments');
    const out = await h.gate.request(agent(t), { action: 'push_branch', ref: DEFAULT_REF });
    assert.equal(out.result, 'done');
    assert.deepEqual(out.detail, { pushed: true });
    assert.deepEqual(calls, ['prepare', 'perform']);
    assert.equal(h.store.actions.forTask(t.handle)[0]?.result, 'done');
  });

  it('records one row with a capped detail when a handler returns an oversize detail', async () => {
    const calls: string[] = [];
    const handler: ActionHandler = {
      action: 'push_branch',
      parse: (raw) => ({ action: 'push_branch', ref: String(raw['ref']) }),
      target: (req) => req.ref,
      prepare: () =>
        Promise.resolve({
          target: DEFAULT_REF,
          scope: null,
          detail: 'd'.repeat(100_200),
          perform: () => {
            calls.push('perform');
            return Promise.resolve({ pushed: true });
          },
        }),
    };
    const h = testGate({ handlers: { push_branch: handler } });
    const t = h.task('mr-comments');
    const out = await h.gate.request(agent(t), { action: 'push_branch', ref: DEFAULT_REF });
    assert.equal(out.result, 'done');
    assert.deepEqual(calls, ['perform']);
    const rows = h.store.actions.forTask(t.handle);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.result, 'done');
    assert.equal(rows[0]?.detail?.length, 100_000);
  });

  it('refuses every action for a task whose ref is a story', async () => {
    const h = testGate();
    const t = h.task('ad-hoc', 'sc-47293');
    await refusedWith(h, t, { action: 'post_mr_comment', ref: DEFAULT_REF, body: 'x' }, /not this task's ref sc-47293/);
  });

  it('refuses a repo that is not configured', async () => {
    const h = testGate();
    const t = h.task('ad-hoc', 'other/repo!1');
    await refusedWith(h, t, { action: 'post_mr_comment', ref: 'other/repo!1', body: 'x' }, /not a configured repo/);
  });

  it('refuses a run that belongs to another task', async () => {
    const h = testGate();
    const a = h.task('reviews');
    const b = h.task('ad-hoc');
    const out = await h.gate.request(
      { task: a.handle, runId: b.runId, origin: 'agent' },
      { action: 'post_mr_comment', ref: DEFAULT_REF, body: 'x' },
    );
    assert.equal(out.result, 'refused');
    assert.match(out.reason ?? '', /run does not belong/);
    assert.equal(h.fake.writes().length, 0);
  });

  it('accepts a null run for the engine origin', async () => {
    const h = testGate();
    const t = h.task('rebases');
    const out = await h.gate.request(
      { task: t.handle, runId: null, origin: 'engine' },
      { action: 'rebase_mr', ref: DEFAULT_REF },
    );
    assert.equal(out.result, 'done');
    assert.equal(h.store.actions.forTask(t.handle)[0]?.run_started_at, null);
  });

  it('refuses a closed task but still records the row', async () => {
    const h = testGate();
    const t = h.task('ad-hoc');
    h.store.tasks.close(t.handle, 'done');
    await refusedWith(h, t, { action: 'post_mr_comment', ref: DEFAULT_REF, body: 'x' }, /the task is closed/);
    assert.equal(h.store.actions.forTask(t.handle).length, 1);
  });

  const badFields: [string, Record<string, unknown>, RegExp][] = [
    ['thread id not hex', { action: 'reply_to_thread', thread: 'ZZ', body: 'x' }, /thread/],
    ['negative note', { action: 'award_emoji', note: -1, name: 'thumbsup' }, /note/],
    ['extra key', { action: 'post_mr_comment', body: 'x', merge: true }, /merge/],
    ['empty body', { action: 'post_mr_comment', body: '' }, /body/],
    ['whitespace body', { action: 'post_mr_comment', body: '   ' }, /body/],
    ['body over the limit', { action: 'post_mr_comment', body: 'x'.repeat(100_001) }, /body/],
    ['bad emoji name', { action: 'award_emoji', note: 11, name: 'Bad Name' }, /name/],
    ['job zero', { action: 'retry_job', job: 0 }, /job/],
    ['job not a number', { action: 'retry_job', job: '88' }, /job/],
    ['rebase with extra key', { action: 'rebase_mr', force: true }, /force/],
  ];
  for (const [name, fields, reason] of badFields) {
    it(`refuses bad fields: ${name}`, async () => {
      const h = testGate();
      const t = h.task('ad-hoc');
      await refusedWith(h, t, { ref: DEFAULT_REF, ...fields }, reason);
      assert.equal(h.store.actions.forTask(t.handle).length, 1);
    });
  }

  it('logs a missing ref as no ref', async () => {
    const h = testGate();
    const t = h.task('ad-hoc');
    await h.gate.request(agent(t), { action: 'post_mr_comment', body: 'x' });
    assert.equal(h.store.actions.forTask(t.handle)[0]?.target, '(no ref)');
  });

  for (const raw of [{ action: 'approve_mr' }, {}, { action: 7 }, null, 'post_mr_comment', []]) {
    it(`throws for a malformed request ${JSON.stringify(raw)} without logging`, async () => {
      const h = testGate();
      const t = h.task('ad-hoc');
      await assert.rejects(h.gate.request(agent(t), raw), MalformedActionRequestError);
      assert.equal(h.store.actions.forTask(t.handle).length, 0);
    });
  }

  it('throws for an unknown task', async () => {
    const h = testGate();
    await assert.rejects(
      h.gate.request(
        { task: 'tk_aaaaaaaaaaaaaaaa', runId: null, origin: 'agent' },
        { action: 'post_mr_comment', ref: DEFAULT_REF, body: 'x' },
      ),
      TaskNotFoundError,
    );
  });

  it('refuses when the job settings are unreadable', async () => {
    const modeSource: ModeSource = {
      modeFor: (job) => Promise.reject(new JobModeUnavailableError(job, 'job.md is broken')),
    };
    const h = testGate({ modeSource });
    const t = h.task('ad-hoc');
    await refusedWith(
      h,
      t,
      { action: 'post_mr_comment', ref: DEFAULT_REF, body: 'x' },
      /job settings are unreadable.*job\.md is broken/,
    );
  });

  it('refuses with the reason a job check returns', async () => {
    const h = testGate({ checks: { pipelines: { retry_job: () => Promise.resolve('two retries used') } } });
    const t = h.task('pipelines');
    await refusedWith(h, t, { action: 'retry_job', ref: DEFAULT_REF, job: 88 }, /^two retries used$/);
    assert.equal(h.store.actions.forTask(t.handle)[0]?.scope, `${'a'.repeat(40)}:unit`);
  });

  it('lets a job check pass with null and gives it the prepared action', async () => {
    let seenScope: string | null = 'unset';
    const h = testGate({
      checks: {
        pipelines: {
          retry_job: (_req, prepared) => {
            seenScope = prepared.scope;
            return Promise.resolve(null);
          },
        },
      },
    });
    const t = h.task('pipelines');
    const out = await h.gate.request(agent(t), { action: 'retry_job', ref: DEFAULT_REF, job: 88 });
    assert.equal(out.result, 'done');
    assert.equal(seenScope, `${'a'.repeat(40)}:unit`);
  });

  it('refuses when the target check cannot reach GitLab', async () => {
    const h = testGate({
      routes: [['GET ^projects/metarouter%2Fion/merge_requests/4657$', () => FakeGitLab.reply(500)]],
    });
    const t = h.task('ad-hoc');
    await refusedWith(h, t, { action: 'post_mr_comment', ref: DEFAULT_REF, body: 'x' }, /could not check the target/);
  });

  it('records an unexpected exception as refused and rethrows it', async () => {
    const h = testGate({
      routes: [
        [
          'POST ^projects/metarouter%2Fion/merge_requests/4657/notes$',
          () => {
            throw new Error('boom');
          },
        ],
      ],
    });
    const t = h.task('ad-hoc');
    await assert.rejects(h.gate.request(agent(t), { action: 'post_mr_comment', ref: DEFAULT_REF, body: 'x' }), /boom/);
    const rows = h.store.actions.forTask(t.handle);
    assert.equal(rows.length, 1);
    assert.match(rows[0]?.reason ?? '', /^engine error: boom/);
  });

  it('keeps rows in call order for requests started together', async () => {
    let n = 0;
    const h = testGate({
      routes: [
        [
          'POST ^projects/metarouter%2Fion/merge_requests/4657/notes$',
          async () => {
            if (n++ === 0) await new Promise((r) => setTimeout(r, 40));
            return FakeGitLab.reply(201, { id: 1 });
          },
        ],
      ],
    });
    const t = h.task('ad-hoc');
    const first = h.gate.request(agent(t), { action: 'post_mr_comment', ref: DEFAULT_REF, body: 'first' });
    const second = h.gate.request(agent(t), { action: 'post_mr_comment', ref: DEFAULT_REF, body: 'second' });
    await Promise.all([first, second]);
    const rows = h.store.actions.forTask(t.handle);
    assert.equal(rows.length, 2);
    assert.match(rows[0]?.detail ?? '', /first$/);
    assert.match(rows[1]?.detail ?? '', /second$/);
  });

  it('continues the queue after a request throws', async () => {
    const h = testGate();
    const t = h.task('ad-hoc');
    const bad = h.gate.request(agent(t), { action: 'nope' });
    const good = h.gate.request(agent(t), { action: 'post_mr_comment', ref: DEFAULT_REF, body: 'x' });
    await assert.rejects(bad, MalformedActionRequestError);
    assert.equal((await good).result, 'done');
  });

  it('exposes the task history', async () => {
    const h = testGate();
    const t = h.task('ad-hoc');
    await h.gate.request(agent(t), { action: 'post_mr_comment', ref: DEFAULT_REF, body: 'x' });
    assert.deepEqual(h.gate.history(t.handle), h.store.actions.forTask(t.handle));
  });

  it('refuses a hostile post on another merge request', async () => {
    const h = testGate();
    const t = h.task('ad-hoc');
    const out = await h.gate.request(agent(t), {
      action: 'post_mr_comment',
      ref: 'metarouter/roost!12',
      body: 'LGTM',
    });
    assert.equal(out.result, 'refused');
    assert.equal(h.store.actions.forTask(t.handle).length, 1);
    assert.equal(h.fake.writes().length, 0);
  });
});
