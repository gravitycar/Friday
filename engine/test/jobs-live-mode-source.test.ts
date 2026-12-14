import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { JobModeUnavailableError } from '../src/actions/errors.js';
import { LiveJobModeSource } from '../src/jobs/live-mode-source.js';
import { REVIEWS_JOB_MD } from './support/job-fixtures.js';
import { BAD_CRON_MD, libraryRig, reviewsWith } from './support/job-library.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

const MD = 'jobs/reviews/job.md';
const LIVE_MD = reviewsWith('mode: dry-run', 'mode: live');

describe('LiveJobModeSource', () => {
  it('reads the live mode', async () => {
    const rig = await libraryRig({ [MD]: LIVE_MD });
    await rig.library.refresh();
    assert.equal(await new LiveJobModeSource(rig.library).modeFor('reviews'), 'live');
  });

  it('reads dry-run from a file that says dry-run', async () => {
    const rig = await libraryRig();
    await rig.library.refresh();
    assert.equal(await new LiveJobModeSource(rig.library).modeFor('reviews'), 'dry-run');
  });

  it('applies a switch to dry-run at once with no refresh', async () => {
    const rig = await libraryRig({ [MD]: LIVE_MD });
    await rig.library.refresh();
    const source = new LiveJobModeSource(rig.library);
    assert.equal(await source.modeFor('reviews'), 'live');
    await rig.write(MD, REVIEWS_JOB_MD);
    assert.equal(await source.modeFor('reviews'), 'dry-run');
  });

  it('keeps the last good mode while the file is broken', async () => {
    const rig = await libraryRig({ [MD]: LIVE_MD });
    await rig.library.refresh();
    await rig.write(MD, BAD_CRON_MD.replace('mode: dry-run', 'mode: live'));
    assert.equal(await new LiveJobModeSource(rig.library).modeFor('reviews'), 'live');
  });

  it('throws JobModeUnavailableError naming the problem when there is no good version', async () => {
    const rig = await libraryRig({ [MD]: BAD_CRON_MD });
    await assert.rejects(
      () => new LiveJobModeSource(rig.library).modeFor('reviews'),
      (err: unknown) => {
        assert.ok(err instanceof JobModeUnavailableError);
        assert.equal(err.job, 'reviews');
        assert.match(err.message, /line 6, schedule:/);
        return true;
      },
    );
  });

  it('throws for a job whose file is missing', async () => {
    const rig = await libraryRig();
    await assert.rejects(() => new LiveJobModeSource(rig.library).modeFor('pipelines'), /job\.md is missing/);
  });
});
