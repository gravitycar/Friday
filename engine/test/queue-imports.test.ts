import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

const dir = path.join(import.meta.dirname, '..', '..', 'src', 'queue');

describe('queue module imports', () => {
  it('start no subprocess and build no claude arguments', () => {
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.ts'));
    assert.ok(files.length >= 9);
    for (const file of files) {
      const text = fs.readFileSync(path.join(dir, file), 'utf8');
      const specs = [...text.matchAll(/from '([^']+)'/g)].map((m) => m[1] as string);
      for (const spec of specs) {
        if (/(^|\/)exec\.js$/.test(spec)) assert.equal(file, 'start-errors.ts', `${file} imports ${spec}`);
        assert.ok(!/child_process/.test(spec), `${file} imports ${spec}`);
        assert.ok(!/claude-args\.js$/.test(spec), `${file} imports ${spec}`);
        assert.ok(!/agent-env\.js$/.test(spec), `${file} imports ${spec}`);
      }
      for (const m of text.matchAll(/import\s*\{([^}]*)\}\s*from\s*'[^']*(?:^|\/)exec\.js'/g)) {
        const names = (m[1] ?? '')
          .split(',')
          .map((n) => n.trim())
          .filter((n) => n !== '');
        assert.deepEqual(names, ['CommandFailedError'], `${file} imports ${names.join(', ')} from exec.js`);
      }
      assert.ok(!/\bspawn\(|\bexecFile\(|\bexecSync\(/.test(text), `${file} starts a process`);
    }
  });

  it('make no GitLab call', () => {
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
      const text = fs.readFileSync(path.join(dir, file), 'utf8');
      const specs = [...text.matchAll(/from '([^']+)'/g)].map((m) => m[1] as string);
      for (const spec of specs) {
        if (/gitlab\//.test(spec)) assert.ok(/errors\.js$/.test(spec), `${file} imports ${spec}`);
      }
    }
  });
});
