import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CommandLineError, SAFE_TOKEN, expandCommandLines } from '../src/permissions/index.js';

const REVIEW = ['python3', '{{skill_dir}}/scripts/codex_review.py', '--repo-path', '.', '--mr', '{{mr_iid}}'];

test('fills placeholders into one line joined by single spaces', () => {
  assert.deepEqual(expandCommandLines([REVIEW], { skill_dir: '/skills/r', mr_iid: '12' }), [
    'python3 /skills/r/scripts/codex_review.py --repo-path . --mr 12',
  ]);
});

test('a missing or empty value names the placeholder', () => {
  assert.throws(
    () => expandCommandLines([REVIEW], { skill_dir: '/s' }),
    (e: Error) => {
      assert.ok(e instanceof CommandLineError);
      assert.match(e.message, /mr_iid/);
      return true;
    },
  );
  assert.throws(() => expandCommandLines([REVIEW], { skill_dir: '/s', mr_iid: '' }), /mr_iid/);
});

test('values with a wildcard, space, quote or shell character are refused', () => {
  assert.throws(
    () => expandCommandLines([REVIEW], { skill_dir: '/s', mr_iid: '1*' }),
    (e: Error) => {
      assert.ok(e instanceof CommandLineError);
      assert.ok(e.message.includes('*'));
      return true;
    },
  );
  for (const bad of ['1 2', "1'", '1"', '1?', '1;x', '1$x', '1`x', '1|x', '1>x', '1\n', '1{', '1\\'])
    assert.throws(() => expandCommandLines([REVIEW], { skill_dir: '/s', mr_iid: bad }), CommandLineError, bad);
});

test('a value is not expanded a second time', () => {
  assert.throws(() => expandCommandLines([['run', '{{a}}']], { a: '{{x}}', x: 'y' }), CommandLineError);
});

test('a line may not start with git, and an empty template is refused', () => {
  assert.throws(() => expandCommandLines([['git', '{{a}}']], { a: 'log' }), CommandLineError);
  assert.throws(() => expandCommandLines([[]], {}), CommandLineError);
});

test('error names the template index', () => {
  assert.throws(() => expandCommandLines([['ok'], ['x', '{{v}}']], { v: 'a b' }), /command line 1/);
});

test('SAFE_TOKEN allows only plain characters', () => {
  for (const ok of ['a', '--repo-path', '/a/b_c.d', 'k=v', 'a@b+c,d:e']) assert.ok(SAFE_TOKEN.test(ok), ok);
  for (const bad of ['', 'a b', '*', 'a?', '~', '#', '!', '%']) assert.ok(!SAFE_TOKEN.test(bad), bad);
});

test('unrelated placeholder names in values are ignored and prototype keys are not values', () => {
  assert.deepEqual(expandCommandLines([['x', '{{a}}']], { a: '1', b: '2' }), ['x 1']);
  assert.throws(() => expandCommandLines([['x', '{{constructor}}']], {}), CommandLineError);
});
