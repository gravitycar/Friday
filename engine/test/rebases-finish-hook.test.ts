import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ActionOutcome } from '../src/actions/types.js';
import { RebaseNotPushedError, rebasesFinishHook } from '../src/jobs/rebases/finish-hook.js';
import type { TaskRecord } from '../src/store/index.js';

const child = { parent_handle: 'tk_parent' } as unknown as TaskRecord;
const top = { parent_handle: null } as unknown as TaskRecord;
const finish = { status: 'done-auto' as const, notes: 'x' };

const outcome = (action: ActionOutcome['action'], result: ActionOutcome['result']): ActionOutcome => ({
  action,
  result,
  target: 'metarouter/ion:feat',
  reason: result === 'refused' ? 'no' : null,
  detail: null,
});

describe('rebasesFinishHook', () => {
  const hook = rebasesFinishHook();

  it('accepts a child that pushed', async () => {
    await hook(child, [outcome('force_push_branch', 'done')], finish);
  });

  it('accepts a child whose push was only recorded in dry-run', async () => {
    await hook(child, [outcome('force_push_branch', 'would')], finish);
  });

  it('throws when the child finished done-auto with no outcomes', async () => {
    await assert.rejects(hook(child, [], finish), (err: unknown) => {
      assert.ok(err instanceof RebaseNotPushedError);
      assert.match(err.message, /handed back no rebased branch/);
      return true;
    });
  });

  it('throws when the only push was refused', async () => {
    await assert.rejects(hook(child, [outcome('force_push_branch', 'refused')], finish), RebaseNotPushedError);
  });

  it('throws when the only outcome is a different action', async () => {
    await assert.rejects(hook(child, [outcome('push_branch', 'done')], finish), RebaseNotPushedError);
  });

  it('does not judge a top-level task', async () => {
    await hook(top, [], finish);
  });
});
