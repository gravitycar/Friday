export const LAUNCHER_MARKER = '# Written by friday install. Do not edit; run friday install again.';
export const POC_ONLY_COMMANDS = [
  'run',
  'list',
  'mode',
  'schedule',
  'inbox',
  'escalate',
  'settle',
  'setup',
  'precheck',
  'gl',
  'sc',
  'qw',
  'act',
] as const;
export const SHARED_COMMANDS = ['status', 'pause', 'resume'] as const;

export interface LauncherInput {
  nodePath: string;
  cliPath: string;
  pocBin: string | null;
}

export function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function renderLauncher(i: LauncherInput): string {
  const lines = ['#!/bin/sh', LAUNCHER_MARKER];
  if (i.pocBin !== null) {
    lines.push(
      `POC=${shq(i.pocBin)}`,
      'poc() { [ -x "$POC" ] || { echo "The Friday POC is no longer at $POC." >&2; exit 1; }; exec "$POC" "$@"; }',
      '[ -n "$FRIDAY_PROCESS" ] && poc "$@"',
      'case "$1" in',
      '  poc) shift; poc "$@" ;;',
      `  ${POC_ONLY_COMMANDS.join('|')}) poc "$@" ;;`,
      `  ${SHARED_COMMANDS.join('|')}) [ "$#" -gt 1 ] && poc "$@" ;;`,
      'esac',
    );
  }
  lines.push(`exec ${shq(i.nodePath)} ${shq(i.cliPath)} "$@"`, '');
  return lines.join('\n');
}

export function parsePocFromLauncher(text: string): string | null {
  const m = /^POC='((?:[^']|'\\'')*)'$/m.exec(text);
  return m?.[1] === undefined ? null : m[1].replace(/'\\''/g, "'");
}
