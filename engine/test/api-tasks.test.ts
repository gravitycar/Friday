import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, it } from 'node:test';
import { API_NOW, DAY_MS, refusal, testApi, type ApiRig } from './support/api.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

const MISSING = 'tk_aaaaaaaaaaaaaaaa';

async function withRig(fn: (rig: ApiRig) => Promise<void>, start?: string): Promise<void> {
  const rig = await testApi(start === undefined ? {} : { storeStart: start });
  try {
    await fn(rig);
  } finally {
    await rig.close();
  }
}

async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(cond(), 'condition was not reached in time');
}

function keysOf(value: unknown, into: string[] = []): string[] {
  if (Array.isArray(value)) value.forEach((v) => keysOf(v, into));
  else if (typeof value === 'object' && value !== null) {
    for (const [k, v] of Object.entries(value)) {
      into.push(k);
      keysOf(v, into);
    }
  }
  return into;
}

describe('tasks.needsMe', () => {
  it('lists escalated items and unapproved agent tasks, newest first', async () => {
    await withRig(async (rig) => {
      const escalated = rig.store.tasks.escalate(rig.reviews(1).handle, 'Needs a look.');
      const awaiting = rig.adHoc(1);
      const approved = rig.adHoc(2);
      rig.store.tasks.approve(approved.handle);
      const plain = rig.reviews(2);
      const { items } = await rig.client.call('tasks.needsMe', {});
      assert.deepEqual(
        items.map((i) => i.handle),
        [awaiting.handle, escalated.handle],
      );
      assert.ok(!items.some((i) => i.handle === approved.handle || i.handle === plain.handle));
      assert.equal(items[0]?.awaiting_approval, true);
      assert.deepEqual(items[0]?.actions, ['approve', 'dismiss']);
      assert.equal(items[1]?.notes_first_line, 'Needs a look.');
      assert.equal(items[1]?.job_name, 'Reviews');
      assert.equal(items[0]?.job_name, 'Ask Friday');
    });
  });

  it('is empty when nothing needs Mike', async () => {
    await withRig(async (rig) => {
      assert.deepEqual((await rig.client.call('tasks.needsMe', {})).items, []);
    });
  });

  it('gives each item a link only when the ref points somewhere', async () => {
    await withRig(async (rig) => {
      const refs = ['metarouter/ion!4657', 'sc-47293', 'jobs/reviews/job.md', 'misc'];
      refs.forEach((ref) => rig.store.tasks.escalate(rig.reviews(0, { ref }).handle, 'x'));
      const { items } = await rig.client.call('tasks.needsMe', {});
      const byRef = new Map(items.map((i) => [i.ref, i]));
      assert.equal(
        byRef.get('metarouter/ion!4657')?.ref_url,
        'https://gitlab.com/metarouter/ion/-/merge_requests/4657',
      );
      assert.equal(byRef.get('sc-47293')?.ref_url, 'https://app.shortcut.com/metarouter/story/47293');
      assert.equal(
        byRef.get('jobs/reviews/job.md')?.ref_url,
        pathToFileURL(path.join(rig.checkout, 'jobs/reviews/job.md')).href,
      );
      assert.equal(byRef.get('misc')?.ref_url, null);
      assert.ok(byRef.get('sc-47293')?.actions.includes('open'));
      assert.ok(!byRef.get('misc')?.actions.includes('open'));
    });
  });
});

describe('tasks.handled', () => {
  async function handledRig(
    fn: (rig: ApiRig, ids: { recent: string; old: string; done: string; roost: string }) => Promise<void>,
  ): Promise<void> {
    const start = new Date(new Date(API_NOW).getTime() - 10 * DAY_MS).toISOString();
    await withRig(async (rig) => {
      const old = rig.reviews(1);
      rig.storeClock.advance(1 * DAY_MS);
      rig.store.tasks.close(old.handle, 'done-auto');
      rig.storeClock.advance(7 * DAY_MS);
      const recent = rig.reviews(2);
      rig.store.tasks.close(recent.handle, 'done-auto');
      const roost = rig.reviews(3, { ref: 'metarouter/roost!5' });
      rig.store.tasks.close(roost.handle, 'done-auto');
      const done = rig.reviews(4);
      rig.store.tasks.escalate(done.handle, 'x');
      rig.store.tasks.close(done.handle, 'done');
      await fn(rig, { recent: recent.handle, old: old.handle, done: done.handle, roost: roost.handle });
    }, start);
  }

  it('defaults to the last 7 days and leaves out done and older tasks', async () => {
    await handledRig(async (rig, ids) => {
      const res = await rig.client.call('tasks.handled', {});
      assert.equal(res.to, API_NOW);
      assert.equal(res.from, new Date(new Date(API_NOW).getTime() - 7 * DAY_MS).toISOString());
      assert.equal(res.search, null);
      const handles = res.items.map((i) => i.handle);
      assert.ok(handles.includes(ids.recent));
      assert.ok(!handles.includes(ids.old));
      assert.ok(!handles.includes(ids.done));
      assert.ok(res.items.every((i) => i.status === 'done-auto'));
    });
  });

  it('widens to an explicit range', async () => {
    await handledRig(async (rig, ids) => {
      const res = await rig.client.call('tasks.handled', { from: '2026-12-01T00:00:00.000Z' });
      assert.ok(res.items.some((i) => i.handle === ids.old));
    });
  });

  it('searches names without regard to case', async () => {
    await handledRig(async (rig, ids) => {
      const res = await rig.client.call('tasks.handled', { search: ' ION ' });
      assert.equal(res.search, 'ION');
      assert.deepEqual(
        res.items.map((i) => i.handle),
        [ids.recent],
      );
      const none = await rig.client.call('tasks.handled', { search: '  ' });
      assert.equal(none.search, null);
      assert.ok(none.items.some((i) => i.handle === ids.roost));
    });
  });

  it('refuses a range that ends before it starts', async () => {
    await withRig(async (rig) => {
      const err = await refusal(
        rig.client.call('tasks.handled', { from: '2026-12-10T00:00:00.000Z', to: '2026-12-09T00:00:00.000Z' }),
      );
      assert.equal(err.code, 'invalid_value');
      assert.equal(err.field, '/from');
    });
  });
});

describe('tasks.get', () => {
  it('returns a parent with children, its run, and its outward actions', async () => {
    await withRig(async (rig) => {
      const parent = rig.reviews(1);
      const a = rig.reviews(2, { parent: parent.handle });
      const b = rig.reviews(3, { parent: parent.handle });
      rig.withSession(parent.handle, '0b5e1c2d-aaaa-bbbb');
      rig.store.tasks.escalate(parent.handle, 'Look.');
      rig.store.actions.record({
        task: parent.handle,
        action: 'post_mr_comment',
        target: 'metarouter/ion!1',
        result: 'would',
        detail: 'Would post: looks fine',
      });
      rig.store.actions.record({
        task: parent.handle,
        action: 'retry_job',
        target: 'metarouter/ion!1',
        result: 'refused',
        reason: 'Over the limit',
      });
      const detail = await rig.client.call('tasks.get', { task: parent.handle });
      assert.equal(detail.task.handle, parent.handle);
      assert.deepEqual(
        detail.children.map((c) => c.handle),
        [a.handle, b.handle],
      );
      assert.equal(detail.parent, null);
      assert.equal(detail.runs.length, 1);
      assert.equal(detail.runs[0]?.cost_usd, 0.5);
      assert.equal(detail.runs[0]?.outcome, 'Reported');
      assert.equal(detail.cost_usd, 0.5);
      assert.deepEqual(
        detail.outward_actions.map((o) => [o.action, o.result, o.detail, o.reason]),
        [
          ['post_mr_comment', 'would', 'Would post: looks fine', null],
          ['retry_job', 'refused', null, 'Over the limit'],
        ],
      );
      const child = await rig.client.call('tasks.get', { task: a.handle });
      assert.equal(child.parent?.handle, parent.handle);
    });
  });

  it('says no such task for an unknown handle', async () => {
    await withRig(async (rig) => {
      const err = await refusal(rig.client.call('tasks.get', { task: MISSING }));
      assert.equal(err.code, 'not_found');
      assert.equal(err.message, 'Friday has no such task.');
    });
  });
});

describe('tasks.done', () => {
  it('closes an escalated task and takes it off the needs-me list', async () => {
    await withRig(async (rig) => {
      const t = rig.store.tasks.escalate(rig.reviews(1).handle, 'x');
      const row = await rig.client.call('tasks.done', { task: t.handle });
      assert.equal(row.status, 'done');
      assert.deepEqual((await rig.client.call('tasks.needsMe', {})).items, []);
    });
  });

  it('is not offered while a child is open and is refused naming the task', async () => {
    await withRig(async (rig) => {
      const parent = rig.store.tasks.escalate(rig.reviews(1).handle, 'x');
      rig.reviews(2, { parent: parent.handle });
      const row = (await rig.client.call('tasks.needsMe', {})).items[0];
      assert.ok(row && !row.actions.includes('done'));
      assert.ok(row?.actions.includes('dismiss'));
      const err = await refusal(rig.client.call('tasks.done', { task: parent.handle }));
      assert.equal(err.code, 'not_allowed');
      assert.ok(err.message.includes(parent.name));
      assert.equal(rig.store.tasks.get(parent.handle).status, 'needs feedback');
    });
  });

  it('is refused for tasks that are not in the needs-me list', async () => {
    await withRig(async (rig) => {
      const fresh = rig.reviews(1);
      const closed = rig.reviews(2);
      rig.store.tasks.close(closed.handle, 'done-auto');
      const awaiting = rig.adHoc(1);
      for (const handle of [fresh.handle, closed.handle, awaiting.handle]) {
        const err = await refusal(rig.client.call('tasks.done', { task: handle }));
        assert.equal(err.code, 'not_allowed');
        assert.equal(err.message, 'Only an item that needs you can be marked Done.');
      }
      assert.equal(rig.store.tasks.get(fresh.handle).status, 'new');
    });
  });

  it('refuses an unknown handle with not_found', async () => {
    await withRig(async (rig) => {
      assert.equal((await refusal(rig.client.call('tasks.done', { task: MISSING }))).code, 'not_found');
    });
  });
});

describe('tasks.dismiss', () => {
  it('cancels a parent and its children and aborts the child run as cancelled', async () => {
    await withRig(async (rig) => {
      const parent = rig.store.tasks.escalate(rig.reviews(1).handle, 'x');
      const child = rig.reviews(2, { parent: parent.handle });
      rig.queue.wake();
      await until(() => rig.launcher.requests.length === 1);
      assert.equal(rig.launcher.requests[0]?.task.handle, child.handle);
      const row = await rig.client.call('tasks.dismiss', { task: parent.handle });
      assert.equal(row.status, 'cancelled');
      assert.equal(rig.store.tasks.get(child.handle).status, 'cancelled');
      assert.equal(rig.launcher.requests[0]?.signal.aborted, true);
      assert.equal(rig.launcher.requests[0]?.signal.reason, 'cancelled');
      assert.match(rig.store.tasks.get(parent.handle).notes, /Dismissed by Mike\./);
    });
  });

  it('is refused for a task that does not need Mike', async () => {
    await withRig(async (rig) => {
      const err = await refusal(rig.client.call('tasks.dismiss', { task: rig.reviews(1).handle }));
      assert.equal(err.code, 'not_allowed');
      assert.equal(err.message, 'Only an item that needs you can be dismissed.');
    });
  });

  it('dismisses an agent task that is awaiting approval', async () => {
    await withRig(async (rig) => {
      const t = rig.adHoc(1);
      assert.equal((await rig.client.call('tasks.dismiss', { task: t.handle })).status, 'cancelled');
    });
  });
});

describe('tasks.approve', () => {
  it('approves an agent task and wakes the queue so the run starts', async () => {
    await withRig(async (rig) => {
      const t = rig.adHoc(1);
      const row = await rig.client.call('tasks.approve', { task: t.handle });
      assert.equal(row.awaiting_approval, false);
      assert.equal(rig.store.tasks.get(t.handle).approved, true);
      assert.equal(row.status, 'new');
      await until(() => rig.launcher.requests.length === 1);
      assert.equal(rig.launcher.requests[0]?.task.handle, t.handle);
    });
  });

  it('is refused for a job task, a second time, and an unknown handle', async () => {
    await withRig(async (rig) => {
      const job = rig.store.tasks.escalate(rig.reviews(1).handle, 'x');
      const err = await refusal(rig.client.call('tasks.approve', { task: job.handle }));
      assert.equal(err.code, 'not_allowed');
      assert.equal(err.message, 'Only a task an agent created can be approved, and only once.');
      const agent = rig.adHoc(1);
      await rig.client.call('tasks.approve', { task: agent.handle });
      assert.equal((await refusal(rig.client.call('tasks.approve', { task: agent.handle }))).code, 'not_allowed');
      assert.equal((await refusal(rig.client.call('tasks.approve', { task: MISSING }))).code, 'not_found');
    });
  });
});

describe('answers carry no numeric ids', () => {
  it('has no id key in any task response', async () => {
    await withRig(async (rig) => {
      const parent = rig.store.tasks.escalate(rig.reviews(1).handle, 'x');
      rig.reviews(2, { parent: parent.handle });
      rig.withSession(parent.handle, '0b5e1c2d-aaaa-bbbb');
      const awaiting = rig.adHoc(1);
      const responses: unknown[] = [
        await rig.client.call('tasks.needsMe', {}),
        await rig.client.call('tasks.handled', { from: '2026-01-01T00:00:00.000Z' }),
        await rig.client.call('tasks.get', { task: parent.handle }),
        await rig.client.call('tasks.approve', { task: awaiting.handle }),
        await rig.client.call('tasks.dismiss', { task: awaiting.handle }).catch(() => null),
      ];
      const keys = keysOf(responses);
      assert.ok(keys.length > 20);
      assert.deepEqual(
        keys.filter((k) => k === 'id' || k.endsWith('_id')),
        [],
      );
    });
  });
});
