import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

const JOBS = path.resolve(import.meta.dirname, '../../../jobs');

describe('Bartleby job prompts', () => {
  for (const job of ['rebases', 'mr-comments']) {
    it(`${job} tells the agent to run git plainly and write files with the Write and Edit tools`, () => {
      const text = readFileSync(path.join(JOBS, job, 'job.md'), 'utf8');
      assert.ok(text.includes('never with a VAR=value prefix'));
      assert.ok(text.includes('Friday already sets GIT_EDITOR'));
      assert.ok(text.includes('Write and Edit tools, never with shell redirection or heredocs'));
    });
  }
});
