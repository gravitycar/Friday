import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { ERROR_ITEM_LABEL, describeProblems, problemLine, UNKNOWN_FOLDER_LABEL } from '../src/jobs/error-items.js';
import { REVIEWS_JOB_MD } from './support/job-fixtures.js';
import { BAD_CRON_MD, libraryRig, reviewsItems, reviewsWith } from './support/job-library.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

const MD = 'jobs/reviews/job.md';
const HANDLED = { from: '2000-01-01T00:00:00.000Z', to: '2100-01-01T00:00:00.000Z' };
const BAD_CRON_61 = reviewsWith('"*/30 7-17 * * 1-5"', '"61 * * * 1-5"');
const THREE_PROBLEMS = reviewsWith('model: opus', 'model: gpt')
  .replace('"*/30 7-17 * * 1-5"', '"61 * * * 1-5"')
  .replace('budget_usd: 5', 'budget_usd: -2');

describe('problemLine and describeProblems', () => {
  const p = (line: number | null, field: string | null, message: string) => ({
    file: MD,
    line,
    field,
    message,
  });

  for (const [name, problem, expected] of [
    ['line and field', p(5, 'schedule', 'bad'), 'line 5, schedule: bad'],
    ['field only', p(null, 'schedule', 'bad'), 'schedule: bad'],
    ['line only', p(5, null, 'bad'), 'line 5: bad'],
    ['neither', p(null, null, 'job.md is missing'), 'job.md is missing'],
  ] as const) {
    it(`formats ${name}`, () => {
      assert.equal(problemLine(problem), expected);
    });
  }

  it('words the closing for last good and for no good version', () => {
    const one = [p(5, 'schedule', 'bad')];
    assert.match(
      describeProblems(MD, one, true),
      /^jobs\/reviews\/job\.md has 1 problem:\n- line 5, schedule: bad\n\n/,
    );
    assert.match(describeProblems(MD, one, true), /still running this job with its last good version/);
    assert.match(describeProblems(MD, one, false), /no good version since the engine started, so it does not run/);
    assert.match(describeProblems(MD, [...one, p(7, 'model', 'x')], true), /has 2 problems:/);
  });

  it('lists problems in line order with unlined ones last', () => {
    const text = describeProblems(MD, [p(null, null, 'z'), p(9, 'a', 'b'), p(2, 'c', 'd')], true);
    assert.ok(text.indexOf('line 2') < text.indexOf('line 9'));
    assert.ok(text.indexOf('line 9') < text.indexOf('- z'));
  });
});

describe('JobErrorItems through the library', () => {
  it('keeps one item per bad file with a note on each changed problem', async () => {
    const rig = await libraryRig();
    await rig.library.refresh();
    await rig.write(MD, BAD_CRON_MD);
    await rig.library.refresh();
    await rig.library.refresh();
    await rig.write(MD, BAD_CRON_61);
    await rig.library.refresh();
    const open = reviewsItems(rig);
    assert.equal(open.length, 1);
    const item = open[0];
    assert.ok(item);
    assert.equal(item.status, 'needs feedback');
    assert.equal(item.job, 'reviews');
    assert.equal(item.ref, MD);
    assert.equal(item.created_by, 'job');
    assert.ok(item.name.startsWith(`${ERROR_ITEM_LABEL} jobs/reviews/job.md, line 6, schedule:`), item.name);
    assert.equal(item.notes.split('Still not valid').length - 1, 1);
  });

  it('names the full jobs path, line, field and the cron message', async () => {
    const rig = await libraryRig();
    await rig.library.refresh();
    await rig.write(MD, BAD_CRON_MD);
    await rig.library.refresh();
    const item = rig.store.tasks.openFor('reviews', MD);
    assert.ok(item);
    assert.ok(item.name.includes('jobs/reviews/job.md'), item.name);
    assert.ok(item.description.includes('jobs/reviews/job.md'));
    assert.ok(item.description.includes('line 6, schedule:'));
    const first = rig.library.status('reviews').problems[0];
    assert.ok(first);
    assert.ok(item.description.includes(first.message));
    assert.match(first.message, /1-8|day|week|range|7/i);
  });

  it('closes the item done-auto with a Fixed note, handled and not needing Mike', async () => {
    const rig = await libraryRig();
    await rig.library.refresh();
    await rig.write(MD, BAD_CRON_MD);
    await rig.library.refresh();
    const item = rig.store.tasks.openFor('reviews', MD);
    assert.ok(item);
    await rig.write(MD, REVIEWS_JOB_MD);
    await rig.library.refresh();
    const closed = rig.store.tasks.get(item.handle);
    assert.equal(closed.status, 'done-auto');
    assert.ok(closed.notes.includes('Fixed: jobs/reviews/job.md is valid again.'));
    assert.deepEqual(
      rig.store.tasks.listHandled(HANDLED).map((t) => t.handle),
      [item.handle],
    );
    assert.deepEqual(reviewsItems(rig), []);
  });

  it('says the job does not run when it never had a good version', async () => {
    const rig = await libraryRig({ [MD]: BAD_CRON_MD });
    await rig.library.start();
    await rig.library.stop();
    const item = rig.store.tasks.openFor('reviews', MD);
    assert.ok(item);
    assert.match(item.description, /no good version since the engine started, so it does not run/);
  });

  it('says it runs on the last good version after a bad edit', async () => {
    const rig = await libraryRig();
    await rig.library.refresh();
    await rig.write(MD, BAD_CRON_MD);
    await rig.library.refresh();
    const item = rig.store.tasks.openFor('reviews', MD);
    assert.ok(item);
    assert.match(item.description, /still running this job with its last good version/);
  });

  it('does not re-create a dismissed item for the same problem, but does for a different one', async () => {
    const rig = await libraryRig();
    await rig.library.refresh();
    await rig.write(MD, BAD_CRON_MD);
    await rig.library.refresh();
    const item = rig.store.tasks.openFor('reviews', MD);
    assert.ok(item);
    rig.store.tasks.cancel(item.handle);
    await rig.library.refresh();
    assert.equal(rig.store.tasks.openFor('reviews', MD), undefined);
    await rig.write(MD, BAD_CRON_61);
    await rig.library.refresh();
    const next = rig.store.tasks.openFor('reviews', MD);
    assert.ok(next);
    assert.notEqual(next.handle, item.handle);
  });

  it('adds a note, not a second task, when an engine restarts with an open item and the file is still bad', async () => {
    const rig = await libraryRig();
    await rig.library.refresh();
    await rig.write(MD, BAD_CRON_MD);
    await rig.library.refresh();
    const restarted = rig.makeLibrary();
    await restarted.refresh();
    assert.equal(reviewsItems(rig).length, 1);
    const item = rig.store.tasks.openFor('reviews', MD);
    assert.ok(item);
    assert.match(item.notes, /Still not valid:[\s\S]*no good version since the engine started/);
    assert.equal(restarted.runnable('reviews'), false);
  });

  it('closes an open item when the engine restarts and the file is valid', async () => {
    const rig = await libraryRig();
    await rig.library.refresh();
    await rig.write(MD, BAD_CRON_MD);
    await rig.library.refresh();
    const item = rig.store.tasks.openFor('reviews', MD);
    assert.ok(item);
    await rig.write(MD, REVIEWS_JOB_MD);
    const restarted = rig.makeLibrary();
    await restarted.refresh();
    assert.equal(rig.store.tasks.get(item.handle).status, 'done-auto');
    assert.equal(restarted.runnable('reviews'), true);
  });

  it('lists every problem sorted by line', async () => {
    const rig = await libraryRig();
    await rig.library.refresh();
    await rig.write(MD, THREE_PROBLEMS);
    await rig.library.refresh();
    const item = rig.store.tasks.openFor('reviews', MD);
    assert.ok(item);
    const bullets = item.description.split('\n').filter((l) => l.startsWith('- '));
    assert.equal(bullets.length, 3);
    const lines = bullets.map((b) => Number(/line (\d+)/.exec(b)?.[1]));
    assert.deepEqual(
      lines,
      [...lines].sort((a, b) => a - b),
    );
    assert.match(item.description, /has 3 problems:/);
  });

  it('opens a separate item for a different bad job', async () => {
    const rig = await libraryRig({ [MD]: BAD_CRON_MD });
    await rig.library.refresh();
    const missing = rig.store.tasks.listNeedsMe().filter((t) => t.job === 'pipelines');
    assert.equal(missing.length, 1);
    assert.ok(missing[0]?.name.includes('jobs/pipelines/job.md'));
    assert.ok(missing[0]?.description.includes('job.md is missing'));
  });

  it('leaves a non-error task on the ref alone, logs an error and keeps the problem in status', async () => {
    const rig = await libraryRig({ 'jobs/ad-hoc/job.md': 'not a job file' });
    const mine = rig.store.tasks.create({
      job: 'ad-hoc',
      ref: 'jobs/ad-hoc/job.md',
      subject: 'tidy this file',
      created_by: 'mike',
      status: 'needs feedback',
    });
    await rig.library.refresh();
    const after = rig.store.tasks.get(mine.handle);
    assert.equal(after.name, mine.name);
    assert.equal(after.status, 'needs feedback');
    assert.equal(after.notes, mine.notes);
    assert.equal(after.description, mine.description);
    assert.ok(rig.lines.some((l) => l['level'] === 'error' && l['msg'] === 'job file error item could not be opened'));
    assert.ok(rig.library.status('ad-hoc').problem !== null);
    assert.equal(rig.store.tasks.listOpen('ad-hoc').filter((t) => t.ref === 'jobs/ad-hoc/job.md').length, 1);
  });

  it('does not close a non-error task on the ref when the file becomes valid', async () => {
    const rig = await libraryRig({ 'jobs/ad-hoc/job.md': 'not a job file' });
    const mine = rig.store.tasks.create({
      job: 'ad-hoc',
      ref: 'jobs/ad-hoc/job.md',
      subject: 'tidy this file',
      created_by: 'mike',
    });
    await rig.library.refresh();
    await rig.write('jobs/ad-hoc/job.md', REVIEWS_JOB_MD.replace('Reviews', 'Ad hoc'));
    await rig.library.refresh();
    assert.equal(rig.store.tasks.get(mine.handle).status, 'new');
  });
});

describe('unknown job folders', () => {
  const FOLDER = 'jobs/quick-wins';
  const unknownOpen = (rig: Awaited<ReturnType<typeof libraryRig>>) =>
    rig.store.tasks.listOpen('ad-hoc').filter((t) => t.name.startsWith(`${UNKNOWN_FOLDER_LABEL} `));

  it('files one ad-hoc item for an unknown folder and closes it when the folder goes', async () => {
    const rig = await libraryRig({ [MD]: REVIEWS_JOB_MD, [`${FOLDER}/notes.md`]: 'x' });
    await rig.library.refresh();
    await rig.library.refresh();
    const items = unknownOpen(rig);
    assert.equal(items.length, 1);
    const item = items[0];
    assert.ok(item);
    assert.ok(item.name.startsWith(`${UNKNOWN_FOLDER_LABEL} jobs/quick-wins, `), item.name);
    assert.equal(item.job, 'ad-hoc');
    assert.equal(item.ref, FOLDER);
    assert.equal(item.status, 'needs feedback');
    assert.match(item.description, /Friday ignores this folder\. Remove or rename it/);
    await rig.remove(FOLDER);
    await rig.library.refresh();
    const closed = rig.store.tasks.get(item.handle);
    assert.equal(closed.status, 'done-auto');
    assert.ok(closed.notes.includes('The folder is gone.'));
  });

  it('never reads the contents of an unknown folder', async () => {
    const rig = await libraryRig({ [MD]: REVIEWS_JOB_MD, [`${FOLDER}/job.md`]: 'not: [valid' });
    await rig.library.refresh();
    const item = unknownOpen(rig)[0];
    assert.ok(item);
    assert.ok(!item.description.includes('not: [valid'));
  });

  it('does not re-create a dismissed unknown-folder item while the folder stays', async () => {
    const rig = await libraryRig({ [MD]: REVIEWS_JOB_MD, [`${FOLDER}/notes.md`]: 'x' });
    await rig.library.refresh();
    const item = unknownOpen(rig)[0];
    assert.ok(item);
    rig.store.tasks.cancel(item.handle);
    await rig.library.refresh();
    await rig.library.refresh();
    assert.deepEqual(unknownOpen(rig), []);
  });

  it('re-creates the item once when the folder disappears and comes back', async () => {
    const rig = await libraryRig({ [MD]: REVIEWS_JOB_MD, [`${FOLDER}/notes.md`]: 'x' });
    await rig.library.refresh();
    const first = unknownOpen(rig)[0];
    assert.ok(first);
    rig.store.tasks.cancel(first.handle);
    await rig.remove(FOLDER);
    await rig.library.refresh();
    await rig.write(`${FOLDER}/notes.md`, 'x');
    await rig.library.refresh();
    await rig.library.refresh();
    const items = unknownOpen(rig);
    assert.equal(items.length, 1);
    assert.notEqual(items[0]?.handle, first.handle);
  });

  it('re-creates a dismissed item once after an engine restart', async () => {
    const rig = await libraryRig({ [MD]: REVIEWS_JOB_MD, [`${FOLDER}/notes.md`]: 'x' });
    await rig.library.refresh();
    const first = unknownOpen(rig)[0];
    assert.ok(first);
    rig.store.tasks.cancel(first.handle);
    const restarted = rig.makeLibrary();
    await restarted.refresh();
    await restarted.refresh();
    const items = unknownOpen(rig);
    assert.equal(items.length, 1);
    assert.notEqual(items[0]?.handle, first.handle);
  });

  it('does not duplicate an open item after an engine restart', async () => {
    const rig = await libraryRig({ [MD]: REVIEWS_JOB_MD, [`${FOLDER}/notes.md`]: 'x' });
    await rig.library.refresh();
    await rig.makeLibrary().refresh();
    assert.equal(unknownOpen(rig).length, 1);
  });

  it('files one item per unknown folder and closes only the ones that went', async () => {
    const rig = await libraryRig({
      [MD]: REVIEWS_JOB_MD,
      [`${FOLDER}/a.md`]: 'x',
      'jobs/scratch/a.md': 'x',
    });
    await rig.library.refresh();
    assert.equal(unknownOpen(rig).length, 2);
    await rig.remove(FOLDER);
    await rig.library.refresh();
    const left = unknownOpen(rig);
    assert.equal(left.length, 1);
    assert.equal(left[0]?.ref, 'jobs/scratch');
  });

  it('ignores dot folders and plain files under jobs/', async () => {
    const rig = await libraryRig({ [MD]: REVIEWS_JOB_MD, 'jobs/.hidden/a.md': 'x', 'jobs/README.md': 'x' });
    await rig.library.refresh();
    assert.deepEqual(unknownOpen(rig), []);
  });

  it('closes only top-level unknown-folder items: children and non-jobs refs stay open', async () => {
    const rig = await libraryRig({ [MD]: REVIEWS_JOB_MD });
    const parent = rig.store.tasks.create({
      job: 'ad-hoc',
      ref: 'topic-1',
      subject: 'a parent',
      created_by: 'mike',
    });
    const child = rig.store.tasks.create({
      job: 'ad-hoc',
      ref: 'jobs/old-child',
      name: `${UNKNOWN_FOLDER_LABEL} jobs/old-child, a child`,
      parent: parent.handle,
      created_by: 'mike',
    });
    const elsewhere = rig.store.tasks.create({
      job: 'ad-hoc',
      ref: 'docs/old',
      name: `${UNKNOWN_FOLDER_LABEL} docs/old, not under jobs`,
      created_by: 'mike',
    });
    const stale = rig.store.tasks.create({
      job: 'ad-hoc',
      ref: 'jobs/old-top',
      name: `${UNKNOWN_FOLDER_LABEL} jobs/old-top, top level`,
      created_by: 'job',
      status: 'needs feedback',
    });
    await rig.library.refresh();
    assert.equal(rig.store.tasks.get(stale.handle).status, 'done-auto');
    assert.equal(rig.store.tasks.get(child.handle).status, 'new');
    assert.equal(rig.store.tasks.get(elsewhere.handle).status, 'new');
    assert.equal(rig.store.tasks.get(parent.handle).status, 'new');
  });

  it('does not touch an ad-hoc error item for a bad ad-hoc job file when syncing unknown folders', async () => {
    const rig = await libraryRig({ [MD]: REVIEWS_JOB_MD, 'jobs/ad-hoc/job.md': 'nope' });
    await rig.library.refresh();
    await rig.library.refresh();
    const item = rig.store.tasks.openFor('ad-hoc', 'jobs/ad-hoc/job.md');
    assert.ok(item);
    assert.ok(item.name.startsWith(`${ERROR_ITEM_LABEL} `));
  });
});
