import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createLogger } from '../src/log.js';
import { MikeIdentity } from '../src/scheduler/identity.js';
import { FakeGitLab, fakeClient } from './support/fake-gitlab.js';

function rig(handler?: () => unknown): { fake: FakeGitLab; identity: MikeIdentity; userCalls: () => number } {
  const fake = new FakeGitLab([['GET user', handler ?? (() => ({ id: 7, username: 'mike' }))]]);
  const log = createLogger({ name: 'test', sink: () => undefined });
  const identity = new MikeIdentity(fakeClient(fake).reader(), log);
  return {
    fake,
    identity,
    userCalls: () => fake.calls.filter((c) => c.path === 'user' || c.path.endsWith('/user')).length,
  };
}

describe('MikeIdentity', () => {
  it('returns the token user and caches it', async () => {
    const { identity, userCalls } = rig();
    assert.equal((await identity.get()).username, 'mike');
    assert.equal((await identity.get()).id, 7);
    assert.equal(userCalls(), 1);
  });

  it('shares one request between concurrent callers', async () => {
    const { identity, userCalls } = rig();
    const all = await Promise.all([identity.get(), identity.get(), identity.get()]);
    assert.ok(all.every((u) => u.id === 7));
    assert.equal(userCalls(), 1);
  });

  it('does not cache a failed fetch', async () => {
    let fail = true;
    const { identity, userCalls } = rig(() => {
      if (fail) throw new Error('down');
      return { id: 7, username: 'mike' };
    });
    await assert.rejects(identity.get());
    fail = false;
    assert.equal((await identity.get()).username, 'mike');
    assert.equal(userCalls(), 2);
  });

  it('refetches after forget', async () => {
    const { identity, userCalls } = rig();
    await identity.get();
    identity.forget();
    await identity.get();
    assert.equal(userCalls(), 2);
  });
});
