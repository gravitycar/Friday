import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { Host, JobKey } from '../src/api/contract.js';
import { routeTask } from '../src/queue/routing.js';
import { testStore } from './support/store.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

function routeFor(job: JobKey, host: Host | null): ReturnType<typeof routeTask> {
  const { store } = testStore();
  const task = store.tasks.create({
    job,
    ref: 'g/p!1',
    subject: 's',
    created_by: 'mike',
    ...(host === null ? {} : { run_host: host }),
  });
  return routeTask(task);
}

const runs: [string, JobKey, Host | null, Host][] = [
  ['reviews with no host', 'reviews', null, 'mac'],
  ['mr-comments with no host', 'mr-comments', null, 'mac'],
  ['pipelines with no host', 'pipelines', null, 'mac'],
  ['rebases child on bartleby', 'rebases', 'bartleby', 'bartleby'],
  ['mr-comments child on bartleby', 'mr-comments', 'bartleby', 'bartleby'],
  ['ad-hoc with no host', 'ad-hoc', null, 'mac'],
  ['ad-hoc on bartleby', 'ad-hoc', 'bartleby', 'bartleby'],
  ['ad-hoc on mac', 'ad-hoc', 'mac', 'mac'],
];

const refusals: [string, JobKey, Host, RegExp][] = [
  ['pipelines on bartleby', 'pipelines', 'bartleby', /pipelines job cannot run there/],
  ['reviews on bartleby', 'reviews', 'bartleby', /Bartleby.*reviews job/],
  ['rebases on mac', 'rebases', 'mac', /the Mac.*rebases job/],
];

describe('routeTask', () => {
  for (const [name, job, host, expected] of runs) {
    it(`runs ${name} on ${expected}`, () => {
      assert.deepEqual(routeFor(job, host), { kind: 'run', host: expected });
    });
  }

  it('leaves a top-level rebases task to the engine', () => {
    assert.deepEqual(routeFor('rebases', null), { kind: 'engine' });
  });

  for (const [name, job, host, message] of refusals) {
    it(`refuses ${name} and names the job and host`, () => {
      const route = routeFor(job, host);
      assert.equal(route.kind, 'refuse');
      if (route.kind === 'refuse') assert.match(route.message, message);
    });
  }
});
