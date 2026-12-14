import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { TokenMissingError, KeychainError, InvalidTokenFormatError } from '../src/credentials/tokens.js';
import { GitLabAuthError, GitLabHttpError, GitLabRateLimitedError } from '../src/gitlab/errors.js';
import { createLogger } from '../src/log.js';
import { PrecheckMissingError, PrecheckTimeoutError, InvalidFindingError } from '../src/scheduler/errors.js';
import {
  CycleFailureItems,
  GITLAB_ACCESS_LABEL,
  GITLAB_ACCESS_REF,
  PRECHECK_ITEM_LABEL,
  classifyCycleError,
} from '../src/scheduler/failure-items.js';
import { testStore } from './support/store.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

function rig(): {
  store: ReturnType<typeof testStore>['store'];
  items: CycleFailureItems;
  lines: Record<string, unknown>[];
  needs: () => ReturnType<ReturnType<typeof testStore>['store']['tasks']['listOpen']>;
} {
  const { store } = testStore();
  const lines: Record<string, unknown>[] = [];
  const log = createLogger({
    name: 'test',
    level: 'debug',
    sink: (l) => lines.push(JSON.parse(l) as Record<string, unknown>),
  });
  return { store, items: new CycleFailureItems(store, log), lines, needs: () => store.tasks.listOpen() };
}

const rateLimit = (): Error => new GitLabRateLimitedError(new Date('2026-12-14T16:00:00.000Z'));

describe('classifyCycleError', () => {
  const cases: [string, unknown, string][] = [
    ['rate limit', rateLimit(), 'transient'],
    ['timeout', new PrecheckTimeoutError('reviews', 300_000), 'transient'],
    ['server error', new GitLabHttpError(503, 'GET', 'projects', 'down'), 'transient'],
    ['type error from a bug', new TypeError('x is undefined'), 'error'],
    ['missing token', new TokenMissingError('gitlab'), 'credential'],
    ['bad token format', new InvalidTokenFormatError('gitlab', 'x'), 'credential'],
    ['keychain', new KeychainError('read', 1, 'locked'), 'credential'],
    ['auth', new GitLabAuthError('GET', 'user'), 'credential'],
    ['missing precheck', new PrecheckMissingError('reviews'), 'error'],
    ['bad finding', new InvalidFindingError('reviews', 'a/b!1', 'nope'), 'error'],
    ['plain error', new Error('boom'), 'error'],
    ['client error status', new GitLabHttpError(404, 'GET', 'projects', 'gone'), 'error'],
  ];
  for (const [name, err, kind] of cases) {
    it(`classifies ${name} as ${kind}`, () => {
      assert.equal(classifyCycleError(err).kind, kind);
    });
  }

  it('words a rate limit with the retry time', () => {
    assert.equal(classifyCycleError(rateLimit()).message, 'GitLab asked Friday to wait until 2026-12-14T16:00:00.000Z');
  });
});

describe('CycleFailureItems', () => {
  it('opens nothing for the first two transient failures and warns each time', () => {
    const { items, needs, lines } = rig();
    items.report('reviews', rateLimit());
    items.report('reviews', rateLimit());
    assert.equal(needs().length, 0);
    assert.equal(lines.filter((l) => l['level'] === 'warn').length, 2);
  });

  it('opens one item at the third transient failure in a row', () => {
    const { items, needs } = rig();
    for (let i = 0; i < 3; i++) items.report('reviews', rateLimit());
    const open = needs();
    assert.equal(open.length, 1);
    assert.ok(open[0]?.name.startsWith(`${PRECHECK_ITEM_LABEL} `));
    assert.equal(open[0]?.status, 'needs feedback');
  });

  it('restarts the transient count after a good cycle', () => {
    const { items, needs } = rig();
    items.report('reviews', rateLimit());
    items.report('reviews', rateLimit());
    items.resolve('reviews');
    items.report('reviews', rateLimit());
    items.report('reviews', rateLimit());
    assert.equal(needs().length, 0);
  });

  it('counts transient failures per job', () => {
    const { items, needs } = rig();
    items.report('reviews', rateLimit());
    items.report('pipelines', rateLimit());
    items.report('reviews', rateLimit());
    items.report('pipelines', rateLimit());
    assert.equal(needs().length, 0);
  });

  it('files one shared access item for credential failures in different jobs', () => {
    const { items, needs, store } = rig();
    items.report('reviews', new TokenMissingError('gitlab'));
    items.report('pipelines', new TokenMissingError('gitlab'));
    const open = needs().filter((t) => t.ref === GITLAB_ACCESS_REF);
    assert.equal(open.length, 1);
    assert.ok(open[0]?.name.startsWith(`${GITLAB_ACCESS_LABEL} `));
    assert.equal(store.tasks.listNeedsMe().length, 1);
  });

  it('closes the shared access item on the next good cycle of any job', () => {
    const { items, needs, store } = rig();
    items.report('reviews', new TokenMissingError('gitlab'));
    const item = needs()[0];
    assert.ok(item);
    items.resolve('pipelines');
    const closed = store.tasks.get(item.handle);
    assert.equal(closed.status, 'done-auto');
    assert.match(closed.notes, /GitLab accepts Friday's token again\./);
  });

  it('files a per-job item at once for another error and notes only a changed message', () => {
    const { items, needs, store } = rig();
    items.report('reviews', new Error('boom'));
    items.report('pipelines', new Error('boom'));
    assert.equal(needs().length, 2);
    const item = store.tasks.openFor('reviews', 'precheck:reviews');
    assert.ok(item);
    items.report('reviews', new Error('boom'));
    const before = store.tasks.get(item.handle).notes;
    items.report('reviews', new Error('bang'));
    assert.notEqual(store.tasks.get(item.handle).notes, before);
    assert.match(store.tasks.get(item.handle).notes, /bang/);
    assert.equal(needs().length, 2);
  });

  it('closes a per-job item with the clean-again note and leaves other jobs alone', () => {
    const { items, store } = rig();
    items.report('reviews', new Error('boom'));
    items.report('pipelines', new Error('boom'));
    const item = store.tasks.openFor('reviews', 'precheck:reviews');
    assert.ok(item);
    items.resolve('reviews');
    const closed = store.tasks.get(item.handle);
    assert.equal(closed.status, 'done-auto');
    assert.match(closed.notes, /The precheck ran cleanly again\./);
    assert.ok(store.tasks.openFor('pipelines', 'precheck:pipelines'));
  });

  it('closes an item left open before a restart on the first good cycle', () => {
    const { items, store, lines } = rig();
    items.report('reviews', new Error('boom'));
    const log = createLogger({ name: 'test', sink: (l) => lines.push(JSON.parse(l) as Record<string, unknown>) });
    new CycleFailureItems(store, log).resolve('reviews');
    assert.equal(store.tasks.openFor('reviews', 'precheck:reviews'), undefined);
  });

  it('leaves a task of Mike on the shared ref alone and logs an error', () => {
    const { items, store, lines } = rig();
    const mine = store.tasks.create({
      job: 'ad-hoc',
      ref: GITLAB_ACCESS_REF,
      subject: 'my own task',
      created_by: 'mike',
    });
    items.report('reviews', new TokenMissingError('gitlab'));
    assert.equal(store.tasks.get(mine.handle).status, mine.status);
    assert.equal(store.tasks.listOpen().length, 1);
    assert.ok(lines.some((l) => l['level'] === 'error'));
    items.resolve('reviews');
    assert.equal(store.tasks.get(mine.handle).closed_at, null);
  });
});

describe('precheck bugs', () => {
  it('opens an item on the first failure of a TypeError', () => {
    const { items, needs } = rig();
    items.report('reviews', new TypeError('x is undefined'));
    assert.equal(needs().length, 1);
  });
});
