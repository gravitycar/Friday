import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface FakeClaudeOptions {
  lines: readonly string[];
  exitCode?: number;
  holdUntil?: string;
  dump: string;
}

export function fixtureLines(name: string): string[] {
  const dir = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
    '..',
    'test',
    'fixtures',
    'stream',
  );
  return fs
    .readFileSync(path.join(dir, `${name}.jsonl`), 'utf8')
    .split('\n')
    .filter((l) => l !== '');
}

export function fakeClaude(dir: string, opts: FakeClaudeOptions): string {
  fs.mkdirSync(dir, { recursive: true });
  const linesFile = path.join(dir, 'lines.jsonl');
  fs.writeFileSync(linesFile, opts.lines.join('\n') + '\n');
  const script = path.join(dir, 'claude');
  const hold = opts.holdUntil ? `while [ ! -e '${opts.holdUntil}' ]; do sleep 0.05; done` : '';
  fs.writeFileSync(
    script,
    [
      '#!/bin/sh',
      `D='${opts.dump}'`,
      'mkdir -p "$D"',
      'pwd -P > "$D/cwd"',
      'env > "$D/env"',
      'for a in "$@"; do printf \'%s\\n\' "$a"; done > "$D/argv"',
      'cat > "$D/stdin"',
      `sed "s#__CWD__#$(pwd -P)#g" '${linesFile}'`,
      hold,
      `exit ${opts.exitCode ?? 0}`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  return script;
}
