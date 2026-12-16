import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { RESUME_MARKER_ENV } from '../src/api/resume.js';
import { RESUME_MARKER } from '../src/bartleby/protocol.js';

const root = path.join(import.meta.dirname, '..', '..');
const sourceDir = path.join(root, 'src', 'bartleby');
const builtDir = path.join(import.meta.dirname, '..', 'src', 'bartleby');

function specifiers(file: string): string[] {
  const text = fs.readFileSync(file, 'utf8');
  return [
    ...[...text.matchAll(/(?:^|\n)\s*(?:import|export)\b[^;'"]*?from\s*'([^']+)'/g)].map((m) => m[1] as string),
    ...[...text.matchAll(/(?:^|\n)\s*import\s*'([^']+)'/g)].map((m) => m[1] as string),
    ...[...text.matchAll(/\bimport\(\s*'([^']+)'\s*\)/g)].map((m) => m[1] as string),
    ...[...text.matchAll(/\brequire\(\s*'([^']+)'\s*\)/g)].map((m) => m[1] as string),
  ];
}

describe('Bartleby module boundaries', () => {
  it('uses the marker name the Resume command sets', () => {
    assert.equal(RESUME_MARKER, RESUME_MARKER_ENV);
    assert.equal(RESUME_MARKER, 'FRIDAY_RESUME');
  });

  it('keeps the compiled runner to node built-ins, layout.js, protocol.js and proc-table.js', () => {
    const found = specifiers(path.join(builtDir, 'runner.js'));
    assert.ok(found.length >= 8);
    for (const spec of found) {
      assert.ok(
        spec.startsWith('node:') || spec === './layout.js' || spec === './protocol.js' || spec === './proc-table.js',
        `runner.js imports ${spec}`,
      );
    }
  });

  it('keeps layout and protocol free of non built-in imports', () => {
    assert.deepEqual(specifiers(path.join(builtDir, 'protocol.js')), []);
    assert.deepEqual(specifiers(path.join(builtDir, 'layout.js')), []);
  });

  it('keeps the process table reader to node built-ins', () => {
    for (const spec of specifiers(path.join(builtDir, 'proc-table.js'))) assert.ok(spec.startsWith('node:'), spec);
  });

  it('starts no subprocess from the launcher, host, clone keeper or handback seam', () => {
    for (const name of ['launcher.ts', 'host.ts', 'clones.ts', 'handback.ts', 'errors.ts', 'index.ts']) {
      const file = path.join(sourceDir, name);
      for (const spec of specifiers(file)) assert.ok(!/child_process/.test(spec), `${name} imports ${spec}`);
      const text = fs.readFileSync(file, 'utf8');
      assert.ok(!/\bspawn\(|\bexecFile\(|\bexecSync\(|\bspawnSync\(/.test(text), `${name} starts a process`);
    }
  });

  it('never builds a remote shell string or a login shell in the transport', () => {
    const text = fs.readFileSync(path.join(sourceDir, 'remote.ts'), 'utf8');
    assert.ok(!/bash|\s-l\b|-lc|shell:\s*true/.test(text.replace(/'-n'/g, '')), 'remote.ts runs a shell');
  });

  it('wraps the runner in the two wrapper scripts with the right role', () => {
    const runner = fs.readFileSync(path.join(root, '..', 'bartleby', 'bin', 'friday-runner'), 'utf8');
    const stage = fs.readFileSync(path.join(root, '..', 'bartleby', 'bin', 'friday-stage'), 'utf8');
    assert.match(runner, /runner\.js worker "\$@"/);
    assert.match(stage, /runner\.js owner "\$@"/);
  });
});
