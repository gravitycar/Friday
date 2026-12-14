import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

const dir = path.join(import.meta.dirname, '..', '..', 'src', 'scheduler');

describe('scheduler module imports', () => {
  it('start no subprocess and import nothing from runs except the prompt encoder', () => {
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.ts'));
    assert.ok(files.length > 0);
    for (const file of files) {
      const text = fs.readFileSync(path.join(dir, file), 'utf8');
      const specs = [...text.matchAll(/from '([^']+)'/g)].map((m) => m[1] as string);
      for (const spec of specs) {
        assert.ok(!/child_process/.test(spec), `${file} imports ${spec}`);
        assert.ok(!/(^|\/)exec\.js$/.test(spec), `${file} imports ${spec}`);
        if (/(^|\/)runs\//.test(spec)) assert.ok(spec.endsWith('runs/prompt.js'), `${file} imports ${spec}`);
      }
    }
  });
});
