import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { REVIEWS_JOB_MD } from './support/job-fixtures.js';
import { queueRig, settle } from './support/queue-rig.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

const REVIEWS = 'jobs/reviews/job.md';

describe('a prompt edit while a run is in progress', () => {
  it('leaves the running run on its original prompt and gives the next run the new one', async () => {
    const rig = await queueRig({ macLimit: 2 });
    const first = rig.reviews(1);
    await rig.queue.pump();
    assert.equal(rig.mac.requests.length, 1);
    const original = rig.mac.requests[0]?.job.template ?? '';
    assert.match(original, /Review \{\{mr_url\}\}\./);

    await rig.lib.write(REVIEWS, REVIEWS_JOB_MD.replace('Review {{mr_url}}.', 'Check {{mr_url}} carefully.'));
    await rig.lib.library.refresh();
    const second = rig.reviews(2);
    await rig.queue.pump();
    await settle();

    assert.equal(rig.mac.requests.length, 2);
    assert.equal(rig.mac.requests[0]?.task.handle, first.handle);
    assert.equal(rig.mac.requests[0]?.job.template, original);
    assert.equal(rig.mac.requests[1]?.task.handle, second.handle);
    assert.match(rig.mac.requests[1]?.job.template ?? '', /Check \{\{mr_url\}\} carefully\./);
    assert.doesNotMatch(rig.mac.requests[1]?.job.template ?? '', /Review \{\{mr_url\}\}\./);
    assert.equal(rig.mac.requests[0]?.signal.aborted, false);
  });
});
