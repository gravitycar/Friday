import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FrontMatterError, JobFileFormatError } from '../src/jobs/errors.js';
import { fileLine, spliceScalar, splitFrontMatter, topLevelPairs } from '../src/jobs/front-matter.js';
import { REVIEWS_JOB_MD } from './support/job-fixtures.js';

function problems(text: string): { message: string; line: number | null }[] {
  try {
    splitFrontMatter(text);
  } catch (err) {
    assert.ok(err instanceof FrontMatterError);
    return [...err.problems];
  }
  return [];
}

describe('splitFrontMatter', () => {
  it('splits the front matter from the body', () => {
    const fm = splitFrontMatter(REVIEWS_JOB_MD);
    assert.ok(fm.body.startsWith('Review {{mr_url}}.'));
    assert.ok(fm.yamlText.startsWith('# Reviews'));
    assert.deepEqual(
      [...topLevelPairs(fm).keys()],
      ['name', 'enabled', 'mode', 'schedule', 'timezone', 'model', 'budget_usd', 'options'],
    );
  });

  it('accepts CRLF line endings', () => {
    const fm = splitFrontMatter(REVIEWS_JOB_MD.replaceAll('\n', '\r\n'));
    assert.ok(fm.body.startsWith('Review'));
    assert.equal(topLevelPairs(fm).size, 8);
  });

  it('refuses a file that does not start with a front matter block', () => {
    assert.deepEqual(problems('name: x\n'), [
      { message: 'job.md must start with a --- front matter block', line: 1, field: null },
    ]);
  });

  it('refuses an unclosed block', () => {
    assert.match(problems('---\nname: x\n')[0]?.message ?? '', /not closed/);
  });

  it('reports a YAML error at its line in job.md', () => {
    const [p] = problems('---\nname: x\nmode: [oops\n---\nbody\n');
    assert.ok(p);
    assert.ok((p.line ?? 0) >= 3);
  });

  it('refuses a duplicate key at the second occurrence', () => {
    const [p] = problems('---\nmodel: opus\nname: x\nmodel: haiku\n---\nbody\n');
    assert.equal(p?.line, 4);
  });

  it('refuses anchors, aliases and tags', () => {
    for (const text of ['---\na: &x 1\nb: *x\n---\n', '---\na: !!str 1\n---\n']) {
      assert.ok(problems(text).some((p) => /anchors, aliases and tags/.test(p.message)));
    }
  });

  it('refuses a front matter that is not a map', () => {
    assert.ok(problems('---\n- a\n- b\n---\nbody\n').length > 0);
  });

  it('maps yaml offsets to job.md lines', () => {
    const fm = splitFrontMatter(REVIEWS_JOB_MD);
    const pair = topLevelPairs(fm).get('name');
    assert.equal(fileLine(fm, pair?.key.range?.[0] ?? 0), 3);
  });
});

describe('spliceScalar', () => {
  const splice = (field: string, value: string | number | boolean, text = REVIEWS_JOB_MD): string =>
    spliceScalar(splitFrontMatter(text), field, value);

  it('changes only the value and keeps a trailing comment', () => {
    const out = splice('model', 'sonnet');
    assert.equal(out, REVIEWS_JOB_MD.replace('model: opus # best for review', 'model: sonnet # best for review'));
  });

  it('keeps single quotes and doubles an inner quote', () => {
    assert.ok(splice('timezone', 'America/Denver').includes("timezone: 'America/Denver'"));
    const single = REVIEWS_JOB_MD.replace('name: Reviews', "name: 'Old'");
    assert.ok(splice('name', "It's", single).includes("name: 'It''s'"));
  });

  it('keeps double quotes and always quotes a cron line', () => {
    assert.ok(splice('schedule', '0 8 * * 1-5').includes('schedule: "0 8 * * 1-5" # weekdays'));
  });

  it('quotes a cron line written plain', () => {
    const text = REVIEWS_JOB_MD.replace('schedule: "*/30 7-17 * * 1-5"', 'schedule: plain');
    assert.ok(splice('schedule', '*/30 * * * *', text).includes('schedule: "*/30 * * * *" # weekdays'));
  });

  it('writes a safe plain string plain and a reserved word quoted', () => {
    assert.ok(splice('mode', 'live').includes('mode: live\n'));
    assert.ok(splice('name', 'true').includes('name: "true"'));
    assert.ok(splice('name', 'Two words').includes('name: "Two words"'));
  });

  it('writes booleans and numbers bare', () => {
    assert.ok(splice('enabled', false).includes('enabled: false\n'));
    assert.ok(splice('budget_usd', 7.5).includes('budget_usd: 7.5\n'));
  });

  it('refuses a non-finite number', () => {
    assert.throws(() => splice('budget_usd', Number.NaN), JobFileFormatError);
  });

  it('refuses a field that is not in the file', () => {
    assert.throws(() => splice('colour', 'red'), /add it by hand/);
  });

  it('refuses a block scalar and a flow map', () => {
    const block = REVIEWS_JOB_MD.replace('schedule: "*/30 7-17 * * 1-5" # weekdays', 'schedule: |\n  0 8 * * *');
    assert.throws(
      () => splice('schedule', '0 9 * * *', block),
      (e) => e instanceof JobFileFormatError && e.field === 'schedule',
    );
    assert.throws(() => splice('options', 'x'), JobFileFormatError);
  });

  it('keeps CRLF endings', () => {
    const crlf = REVIEWS_JOB_MD.replaceAll('\n', '\r\n');
    const out = splice('model', 'haiku', crlf);
    assert.equal(out, crlf.replace('model: opus', 'model: haiku'));
  });
});
