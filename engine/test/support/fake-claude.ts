import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach } from 'node:test';

export interface FakeClaudeOptions {
  lines: readonly string[];
  exitCode?: number;
  holdUntil?: string;
  dump: string;
  /** Start a background `sleep` that outlives the fake claude unless the whole process group is killed. */
  grandchild?: boolean;
}

/** The longest a fake claude waits for its hold file, so a test that dies mid-run cannot leave it looping. */
export const HOLD_LIMIT_SECONDS = 120;

const dumps = new Set<string>();

function readPid(file: string): number | undefined {
  try {
    const n = Number.parseInt(fs.readFileSync(file, 'utf8').trim(), 10);
    return Number.isInteger(n) && n > 1 ? n : undefined;
  } catch {
    return undefined;
  }
}

export function fakeClaudePids(dump: string): { claude?: number; grandchild?: number } {
  const claude = readPid(path.join(dump, 'pid'));
  const grandchild = readPid(path.join(dump, 'grandchild'));
  return { ...(claude === undefined ? {} : { claude }), ...(grandchild === undefined ? {} : { grandchild }) };
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Kill the process group of every fake claude this test file started, whatever state its test ended in. */
export function reapFakeClaudes(): void {
  for (const dump of dumps) {
    const { claude, grandchild } = fakeClaudePids(dump);
    for (const [pid, group] of [
      [claude, true],
      [grandchild, false],
    ] as const) {
      if (pid === undefined) continue;
      try {
        process.kill(group ? -pid : pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  }
  dumps.clear();
}

afterEach(reapFakeClaudes);

/** Wait for a file a fake claude writes, and fail with a clear message instead of reading it half-written or missing. */
export async function waitForFile(file: string, timeoutMs = 20_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!fs.existsSync(file)) {
    if (Date.now() > end) throw new Error(`The fake claude never wrote ${file}.`);
    await new Promise((r) => setTimeout(r, 25));
  }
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
  dumps.add(opts.dump);
  const hold = opts.holdUntil
    ? `i=0; while [ ! -e '${opts.holdUntil}' ] && [ $i -lt ${HOLD_LIMIT_SECONDS * 20} ]; do sleep 0.05; i=$((i+1)); done`
    : '';
  const grandchild = opts.grandchild
    ? `sleep ${HOLD_LIMIT_SECONDS} </dev/null >/dev/null 2>&1 & echo $! | w "$D/grandchild"`
    : '';
  fs.writeFileSync(
    script,
    [
      '#!/bin/sh',
      `D='${opts.dump}'`,
      'mkdir -p "$D"',
      // Every dump file is written whole and renamed into place, so a test that sees the file sees all of it.
      'w() { cat > "$1.tmp" && mv "$1.tmp" "$1"; }',
      'echo $$ | w "$D/pid"',
      'pwd -P | w "$D/cwd"',
      'env | w "$D/env"',
      'for a in "$@"; do printf \'%s\\n\' "$a"; done | w "$D/argv"',
      'cat | w "$D/stdin"',
      grandchild,
      `sed "s#__CWD__#$(pwd -P)#g" '${linesFile}'`,
      hold,
      `exit ${opts.exitCode ?? 0}`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  return script;
}
