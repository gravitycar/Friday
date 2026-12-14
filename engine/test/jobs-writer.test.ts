import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { writeFileAtomic } from '../src/atomic-write.js';
import {
  InvalidJobValueError,
  JobFieldNotEditableError,
  JobFileChangedError,
  JobFileFormatError,
  JobFileInvalidError,
} from '../src/jobs/errors.js';
import { checkJobField, setJobField } from '../src/jobs/job-writer.js';
import { makeCheckout, REVIEWS_JOB_MD } from './support/job-fixtures.js';

const NOW = new Date('2026-12-14T00:00:00Z');
const AD_HOC = '---\nname: Ask\nmode: dry-run\nmodel: opus\nbudget_usd: 5\n---\n{{task_prompt}}\n';

async function setup(text: string = REVIEWS_JOB_MD, key = 'reviews'): Promise<{ root: string; file: string }> {
  const root = await makeCheckout({ [`jobs/${key}/job.md`]: text });
  return { root, file: path.join(root, 'jobs', key, 'job.md') };
}

function changedLines(a: string, b: string): [string, string][] {
  const x = a.split('\n');
  const y = b.split('\n');
  assert.equal(x.length, y.length);
  return x.flatMap((l, i): [string, string][] => (l === y[i] ? [] : [[l, y[i] as string]]));
}

describe('setJobField', () => {
  it('changes exactly one line and keeps comments and body', async () => {
    const { root, file } = await setup();
    const r = await setJobField(root, { job: 'reviews', field: 'model', value: 'sonnet' }, NOW);
    const after = await fs.readFile(file, 'utf8');
    assert.deepEqual(changedLines(REVIEWS_JOB_MD, after), [
      ['model: opus # best for review', 'model: sonnet # best for review'],
    ]);
    assert.equal(r.job.settings.model, 'sonnet');
    assert.equal(r.job.text, after);
  });

  it('keeps the trailing comment when the quoted schedule changes', async () => {
    const { root, file } = await setup();
    await setJobField(root, { job: 'reviews', field: 'schedule', value: '0 8 * * 1-5' }, NOW);
    assert.deepEqual(changedLines(REVIEWS_JOB_MD, await fs.readFile(file, 'utf8')), [
      ['schedule: "*/30 7-17 * * 1-5" # weekdays', 'schedule: "0 8 * * 1-5" # weekdays'],
    ]);
  });

  it('keeps single quotes on the time zone', async () => {
    const { root, file } = await setup();
    await setJobField(root, { job: 'reviews', field: 'timezone', value: 'America/New_York' }, NOW);
    assert.deepEqual(changedLines(REVIEWS_JOB_MD, await fs.readFile(file, 'utf8')), [
      ["timezone: 'America/Los_Angeles'", "timezone: 'America/New_York'"],
    ]);
  });

  it('quotes a cron line written plain and reparses it to the same string', async () => {
    const plain = REVIEWS_JOB_MD.replace('schedule: "*/30 7-17 * * 1-5"', 'schedule: nightly');
    const { root, file } = await setup(plain);
    const r = await setJobField(root, { job: 'reviews', field: 'schedule', value: '0 8 * * 1-5' }, NOW);
    assert.ok((await fs.readFile(file, 'utf8')).includes('schedule: "0 8 * * 1-5" # weekdays'));
    assert.equal(r.job.settings.schedule, '0 8 * * 1-5');
  });

  it('writes a boolean and a number', async () => {
    const { root, file } = await setup();
    await setJobField(root, { job: 'reviews', field: 'enabled', value: false }, NOW);
    const r = await setJobField(root, { job: 'reviews', field: 'budget_usd', value: 7.5 }, NOW);
    const after = await fs.readFile(file, 'utf8');
    assert.ok(after.includes('enabled: false\n'));
    assert.ok(after.includes('budget_usd: 7.5\n'));
    assert.deepEqual(r.next_runs, []);
  });

  it('keeps CRLF line endings and changes one line', async () => {
    const crlf = REVIEWS_JOB_MD.replaceAll('\n', '\r\n');
    const { root, file } = await setup(crlf);
    await setJobField(root, { job: 'reviews', field: 'mode', value: 'live' }, NOW);
    const after = await fs.readFile(file, 'utf8');
    assert.deepEqual(changedLines(crlf, after), [['mode: dry-run\r', 'mode: live\r']]);
  });

  it('keeps the file mode', async () => {
    const { root, file } = await setup();
    await fs.chmod(file, 0o640);
    await setJobField(root, { job: 'reviews', field: 'mode', value: 'live' }, NOW);
    assert.equal((await fs.stat(file)).mode & 0o777, 0o640);
  });

  it('returns the next runs for the new schedule', async () => {
    const { root } = await setup();
    const r = await setJobField(root, { job: 'reviews', field: 'schedule', value: '0 9 * * *' }, NOW);
    assert.equal(r.next_runs.length, 3);
    assert.equal(r.next_runs[0]?.toISOString(), '2026-12-14T17:00:00.000Z');
  });

  it('refuses a bad value and leaves the file unchanged', async () => {
    const { root, file } = await setup();
    await assert.rejects(
      setJobField(root, { job: 'reviews', field: 'schedule', value: '61 * * * *' }, NOW),
      (e) => e instanceof InvalidJobValueError && e.field === 'schedule',
    );
    assert.equal(await fs.readFile(file, 'utf8'), REVIEWS_JOB_MD);
  });

  it('refuses a value of the wrong type', async () => {
    const { root } = await setup();
    await assert.rejects(
      setJobField(root, { job: 'reviews', field: 'enabled', value: 'yes' } as never, NOW),
      InvalidJobValueError,
    );
  });

  it('refuses a schedule edit on ad-hoc', async () => {
    const { root, file } = await setup(AD_HOC, 'ad-hoc');
    await assert.rejects(
      setJobField(root, { job: 'ad-hoc', field: 'schedule', value: '0 8 * * *' }, NOW),
      JobFieldNotEditableError,
    );
    assert.equal(await fs.readFile(file, 'utf8'), AD_HOC);
  });

  it('edits an editable ad-hoc field', async () => {
    const { root } = await setup(AD_HOC, 'ad-hoc');
    const r = await setJobField(root, { job: 'ad-hoc', field: 'budget_usd', value: 9 }, NOW);
    assert.equal(r.job.settings.budget_usd, 9);
    assert.deepEqual(r.next_runs, []);
  });

  it('lets a broken field be fixed through Settings', async () => {
    const broken = REVIEWS_JOB_MD.replace("'America/Los_Angeles'", "'Pacific'");
    const { root, file } = await setup(broken);
    const r = await setJobField(root, { job: 'reviews', field: 'timezone', value: 'America/Denver' }, NOW);
    assert.equal(r.job.settings.timezone, 'America/Denver');
    assert.ok((await fs.readFile(file, 'utf8')).includes("timezone: 'America/Denver'"));
  });

  it('refuses when another field is still broken and writes nothing', async () => {
    const broken = REVIEWS_JOB_MD.replace('model: opus', 'model: gpt-5');
    const { root, file } = await setup(broken);
    await assert.rejects(
      setJobField(root, { job: 'reviews', field: 'mode', value: 'live' }, NOW),
      (e) => e instanceof JobFileInvalidError && e.problems.some((p) => p.field === 'model'),
    );
    assert.equal(await fs.readFile(file, 'utf8'), broken);
  });

  it('refuses a block scalar and writes nothing', async () => {
    const block = REVIEWS_JOB_MD.replace('schedule: "*/30 7-17 * * 1-5" # weekdays', 'schedule: |\n  0 8 * * *');
    const { root, file } = await setup(block);
    await assert.rejects(
      setJobField(root, { job: 'reviews', field: 'schedule', value: '0 9 * * *' }, NOW),
      (e) => e instanceof JobFileFormatError && e.field === 'schedule',
    );
    assert.equal(await fs.readFile(file, 'utf8'), block);
  });

  it('refuses a missing job.md', async () => {
    const root = await makeCheckout({});
    await assert.rejects(setJobField(root, { job: 'reviews', field: 'mode', value: 'live' }, NOW), JobFileFormatError);
  });

  it('keeps a concurrent edit and reports the conflict', async () => {
    const { root, file } = await setup();
    const mikes = `${REVIEWS_JOB_MD}\nMike added this.\n`;
    await assert.rejects(
      setJobField(root, { job: 'reviews', field: 'model', value: 'haiku' }, NOW, {
        afterRead: () => fs.writeFile(file, mikes),
      }),
      JobFileChangedError,
    );
    assert.equal(await fs.readFile(file, 'utf8'), mikes);
  });

  it('leaves the old file and no temp file when the rename fails', async () => {
    const { root, file } = await setup();
    await assert.rejects(
      setJobField(root, { job: 'reviews', field: 'model', value: 'haiku' }, NOW, {
        beforeRename: () => {
          throw new Error('disk gone');
        },
      }),
      /disk gone/,
    );
    assert.equal(await fs.readFile(file, 'utf8'), REVIEWS_JOB_MD);
    assert.deepEqual((await fs.readdir(path.dirname(file))).sort(), ['job.md']);
  });

  it('writes nothing when the value is already the current one', async () => {
    const { root, file } = await setup();
    const before = await fs.stat(file);
    await setJobField(root, { job: 'reviews', field: 'mode', value: 'dry-run' }, NOW);
    assert.equal((await fs.stat(file)).mtimeMs, before.mtimeMs);
  });
});

describe('checkJobField', () => {
  it('returns next runs and writes nothing', async () => {
    const { root, file } = await setup();
    const before = await fs.stat(file);
    const r = await checkJobField(root, { job: 'reviews', field: 'schedule', value: '0 9 * * *' }, NOW);
    assert.equal(r.next_runs.length, 3);
    assert.equal(r.job.settings.schedule, '0 9 * * *');
    const after = await fs.stat(file);
    assert.equal(after.mtimeMs, before.mtimeMs);
    assert.equal(await fs.readFile(file, 'utf8'), REVIEWS_JOB_MD);
  });

  it('refuses the same things set does', async () => {
    const { root } = await setup();
    await assert.rejects(
      checkJobField(root, { job: 'reviews', field: 'schedule', value: '61 * * * *' }, NOW),
      InvalidJobValueError,
    );
    await assert.rejects(
      checkJobField(root, { job: 'ad-hoc', field: 'schedule', value: '0 8 * * *' }, NOW),
      JobFieldNotEditableError,
    );
  });
});

describe('writeFileAtomic', () => {
  it('creates a new file with the given mode', async () => {
    const root = await makeCheckout({});
    const file = path.join(root, 'new.json');
    await writeFileAtomic(file, 'hi', 0o600);
    assert.equal(await fs.readFile(file, 'utf8'), 'hi');
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  });

  it('defaults a new file to 0644', async () => {
    const root = await makeCheckout({});
    const file = path.join(root, 'new.txt');
    await writeFileAtomic(file, 'hi');
    assert.equal((await fs.stat(file)).mode & 0o777, 0o644);
  });

  it('removes the temp file and keeps the old content on failure', async () => {
    const root = await makeCheckout({ 'a.txt': 'old' });
    const file = path.join(root, 'a.txt');
    await assert.rejects(
      writeFileAtomic(file, 'new', undefined, {
        beforeRename: () => {
          throw new Error('boom');
        },
      }),
      /boom/,
    );
    assert.equal(await fs.readFile(file, 'utf8'), 'old');
    assert.deepEqual(await fs.readdir(root), ['a.txt']);
  });
});
