import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { ReviewerToolMissingError, resolveReviewerTools } from '../src/jobs/reviews/tools.js';
import { restoreRoot, tempRoot } from './support/temp-root.js';

afterEach(restoreRoot);

async function stub(dir: string, name: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, name), '#!/bin/sh\n', { mode: 0o755 });
}

const fakeRun = async (file: string): Promise<string> =>
  Promise.resolve(path.basename(path.dirname(file)) === 'old' ? '3.9' : '3.14');

describe('reviewer tools', () => {
  it('puts the folders of python, codex and glab on the path', async () => {
    const root = tempRoot();
    const a = path.join(root, 'a');
    const b = path.join(root, 'b');
    await stub(a, 'python3');
    await stub(b, 'codex');
    await stub(b, 'glab');
    const tools = await resolveReviewerTools({ dirs: [a, b], run: fakeRun });
    assert.deepEqual(tools.pathDirs, [a, b]);
  });

  it('skips a python older than 3.10', async () => {
    const root = tempRoot();
    const old = path.join(root, 'old');
    const b = path.join(root, 'b');
    await stub(old, 'python3');
    await stub(b, 'python3');
    await stub(b, 'codex');
    await stub(b, 'glab');
    const tools = await resolveReviewerTools({ dirs: [old, b], run: fakeRun });
    assert.deepEqual(tools.pathDirs, [b]);
  });

  it('fails loudly when codex is missing', async () => {
    const root = tempRoot();
    await stub(root, 'python3');
    await stub(root, 'glab');
    await assert.rejects(resolveReviewerTools({ dirs: [root], run: fakeRun }), (e: unknown) => {
      assert.ok(e instanceof ReviewerToolMissingError);
      assert.match(e.message, /codex/);
      return true;
    });
  });
});

describe('reviewer tools missing', () => {
  const rejectsNaming = async (dirs: string[], name: string, run = fakeRun) =>
    assert.rejects(resolveReviewerTools({ dirs, run }), (e: unknown) => {
      assert.ok(e instanceof ReviewerToolMissingError);
      assert.match(e.message, new RegExp(name));
      return true;
    });

  it('fails loudly when glab is missing', async () => {
    const root = tempRoot();
    await stub(root, 'python3');
    await stub(root, 'codex');
    await rejectsNaming([root], 'glab');
  });

  it('fails loudly when python3 is missing', async () => {
    const root = tempRoot();
    await stub(root, 'codex');
    await stub(root, 'glab');
    await rejectsNaming([root], 'python3');
  });

  it('fails loudly when every python3 is older than 3.10', async () => {
    const root = tempRoot();
    const old = path.join(root, 'old');
    await stub(old, 'python3');
    await stub(old, 'codex');
    await stub(old, 'glab');
    await rejectsNaming([old], 'python3');
  });

  it('does not take a non-executable file as a tool', async () => {
    const root = tempRoot();
    await stub(root, 'python3');
    await stub(root, 'glab');
    await fs.writeFile(path.join(root, 'codex'), 'x', { mode: 0o644 });
    await rejectsNaming([root], 'codex');
  });
});
