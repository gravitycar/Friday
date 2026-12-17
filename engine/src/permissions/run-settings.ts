import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import type { GuardConfig, GuardPassThrough } from '../guard/merge-guard.js';
import { expandCommandLines, SAFE_TOKEN } from './command-lines.js';
import { GuardSourceMissingError, RunSettingsInputError, RunSettingsInvalidError } from './errors.js';
import { buildProfileRules, resolveProfilePaths, type PermissionRules, type RunPermissionInput } from './profiles.js';

export interface RunFileOptions {
  nodePath?: string;
  guardSource?: string;
  probePassThrough?: readonly GuardPassThrough[];
}
export type RunFileName = 'settings.json' | 'guard-config.json' | 'merge-guard.mjs' | 'merge-guard.sh';
export const RUN_FILE_NAMES: readonly RunFileName[] = [
  'settings.json',
  'guard-config.json',
  'merge-guard.mjs',
  'merge-guard.sh',
];
export interface RunFiles {
  dir: string;
  files: Readonly<Record<RunFileName, string>>;
  exactLines: readonly string[];
}
export interface WrittenRunSettings {
  dir: string;
  settingsPath: string;
  exactLines: readonly string[];
}

const MAX_SETTINGS_BYTES = 2 * 1024 * 1024;
const SETTINGS_KEYS = ['permissions', 'hooks', 'disableAllHooks', 'enableAllProjectMcpServers', 'crossSessionInbound'];
export const GUARD_HOOK_TIMEOUT_SECONDS = 30;
export const GUARD_DEADLINE_SECONDS = 20;
const BASE_DEFAULT_BRANCHES = ['master', 'main', 'develop'];

function defaultGuardSource(): string {
  return fileURLToPath(new URL('../guard/merge-guard.js', import.meta.url));
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function checkDir(dir: string): void {
  if (!path.isAbsolute(dir)) throw new RunSettingsInputError(`run folder ${dir} must be absolute`);
  if (dir.includes("'")) throw new RunSettingsInputError('run folder may not contain a single quote');
}

function readGuardSource(source: string): string {
  try {
    return readFileSync(source, 'utf8');
  } catch (e) {
    throw new GuardSourceMissingError(`compiled guard not found at ${source}: ${(e as Error).message}`);
  }
}

function settingsObject(profile: RunPermissionInput['profile'], dir: string, rules: PermissionRules): unknown {
  return {
    permissions: {
      defaultMode: 'dontAsk',
      disableBypassPermissionsMode: 'disable',
      allow: rules.allow,
      deny: rules.deny,
      additionalDirectories: rules.additionalDirectories,
    },
    hooks: {
      PreToolUse: [
        {
          matcher: profile === 'mac-reader' ? 'Bash|Read|Grep|Glob' : 'Bash',
          hooks: [{ type: 'command', command: `/bin/sh '${dir}/merge-guard.sh'`, timeout: 30 }],
        },
      ],
    },
    disableAllHooks: false,
    enableAllProjectMcpServers: false,
    crossSessionInbound: 'refuse',
  };
}

export function wrapperScript(nodePath: string, deadlineSeconds: number = GUARD_DEADLINE_SECONDS): string {
  if (!Number.isInteger(deadlineSeconds) || deadlineSeconds < 1)
    throw new RunSettingsInputError(`guard deadline ${deadlineSeconds} must be a whole number of seconds, at least 1`);
  return [
    '#!/bin/sh',
    'HERE=$(cd "$(dirname "$0")" && pwd) || exit 2',
    'TMP=$(mktemp -d "${TMPDIR:-/tmp}/friday-guard.XXXXXX") || {',
    `  echo "Friday's merge guard could not run, so this tool call is blocked." >&2`,
    '  exit 2',
    '}',
    'NP=',
    'WD=',
    'cleanup() {',
    '  if [ -n "$WD" ]; then kill "$WD" 2>/dev/null; fi',
    '  if [ -n "$NP" ]; then kill -KILL "$NP" 2>/dev/null; fi',
    '  rm -rf "$TMP"',
    '}',
    'trap cleanup EXIT',
    "trap 'exit 2' HUP INT TERM",
    'cat > "$TMP/in" || exit 2',
    `'${nodePath}' "$HERE/merge-guard.mjs" "$HERE/guard-config.json" < "$TMP/in" > "$TMP/out" 2>/dev/null &`,
    'NP=$!',
    '(',
    '  i=0',
    `  while [ "$i" -lt ${deadlineSeconds} ]; do`,
    '    sleep 1',
    '    kill -0 "$NP" 2>/dev/null || exit 0',
    '    i=$((i + 1))',
    '  done',
    '  kill -TERM "$NP" 2>/dev/null',
    '  sleep 1',
    '  kill -KILL "$NP" 2>/dev/null',
    ') > /dev/null 2>&1 < /dev/null &',
    'WD=$!',
    'wait "$NP"',
    'RC=$?',
    'kill "$WD" 2>/dev/null',
    'WD=',
    'NP=',
    'if [ "$RC" -eq 0 ]; then',
    '  OUT=$(cat "$TMP/out")',
    '  if [ -n "$OUT" ]; then printf \'%s\\n\' "$OUT"; exit 0; fi',
    'fi',
    'if [ "$RC" -eq 143 ] || [ "$RC" -eq 137 ]; then',
    `  echo "Friday's merge guard did not answer in time, so this tool call is blocked." >&2`,
    '  exit 2',
    'fi',
    `echo "Friday's merge guard could not run, so this tool call is blocked." >&2`,
    'exit 2',
    '',
  ].join('\n');
}

export function renderRunFiles(input: RunPermissionInput, dir: string, opts: RunFileOptions = {}): RunFiles {
  checkDir(dir);
  const nodePath = opts.nodePath ?? process.execPath;
  if (!path.isAbsolute(nodePath) || nodePath.includes("'"))
    throw new RunSettingsInputError(`node path ${nodePath} must be absolute with no single quote`);
  const exactLines = expandCommandLines(input.commandLines, input.values);
  const rules = buildProfileRules(input, exactLines);
  const guardText = readGuardSource(opts.guardSource ?? defaultGuardSource());
  const resolved = resolveProfilePaths(input);
  const roots = [resolved.workDir, ...resolved.readRoots];
  const config: GuardConfig = {
    version: 1,
    profile: input.profile,
    workDir: resolved.workDir,
    readRoots: [...new Set(roots)],
    exactCommands: exactLines,
    defaultBranches: [...new Set([...BASE_DEFAULT_BRANCHES, input.defaultBranch])],
    ...(opts.probePassThrough === undefined || opts.probePassThrough.length === 0
      ? {}
      : { probePassThrough: opts.probePassThrough }),
  };
  return {
    dir,
    files: {
      'settings.json': `${JSON.stringify(settingsObject(input.profile, dir, rules), null, 2)}\n`,
      'guard-config.json': `${JSON.stringify(config, null, 2)}\n`,
      'merge-guard.mjs': guardText,
      'merge-guard.sh': wrapperScript(nodePath),
    },
    exactLines,
  };
}

export async function writeRunSettings(
  input: RunPermissionInput,
  dir: string,
  opts: RunFileOptions = {},
): Promise<WrittenRunSettings> {
  const rendered = renderRunFiles(input, dir, opts);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  if ((await fs.readdir(dir)).length > 0) throw new RunSettingsInputError(`run folder ${dir} is not empty`);
  await fs.chmod(dir, 0o700);
  for (const name of RUN_FILE_NAMES) {
    const mode = name === 'merge-guard.sh' ? 0o555 : 0o444;
    const file = path.join(dir, name);
    await fs.writeFile(file, rendered.files[name], { flag: 'wx', mode });
    await fs.chmod(file, mode);
  }
  await validateRunFiles(dir, rendered);
  return { dir, settingsPath: path.join(dir, 'settings.json'), exactLines: rendered.exactLines };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function checkSettings(text: string, dir: string, exact: ReadonlySet<string>, problems: string[]): void {
  if (Buffer.byteLength(text) > MAX_SETTINGS_BYTES) problems.push('settings.json is larger than 2 MiB');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    problems.push(`settings.json does not parse: ${(e as Error).message}`);
    return;
  }
  if (!isRecord(parsed)) {
    problems.push('settings.json is not an object');
    return;
  }
  const keys = Object.keys(parsed).sort().join(',');
  if (keys !== [...SETTINGS_KEYS].sort().join(','))
    problems.push(`settings.json has the wrong top-level keys: ${keys}`);
  if (parsed['crossSessionInbound'] !== 'refuse') problems.push('crossSessionInbound is not "refuse"');
  const perms = parsed['permissions'];
  if (!isRecord(perms)) {
    problems.push('settings.json has no permissions object');
    return;
  }
  if (perms['defaultMode'] !== 'dontAsk') problems.push('permissions.defaultMode is not dontAsk');
  if (perms['disableBypassPermissionsMode'] !== 'disable')
    problems.push('permissions.disableBypassPermissionsMode is not "disable"');
  for (const list of ['allow', 'deny'] as const) {
    const rules = perms[list];
    if (!Array.isArray(rules)) {
      problems.push(`permissions.${list} is not a list`);
      continue;
    }
    for (const rule of rules) {
      if (typeof rule !== 'string') {
        problems.push(`permissions.${list} holds a rule that is not text`);
        continue;
      }
      if (list === 'allow' && ['Bash', 'Edit', 'Write', 'Read'].includes(rule))
        problems.push(`allow rule ${rule} is not limited`);
      if (/dangerously|bypass|acceptEdits|--permission-mode/i.test(rule))
        problems.push(`rule ${rule} names a permission mode`);
      const isExact = rule.startsWith('Bash(') && exact.has(rule.slice(5, -1));
      if (!isExact && rule.includes('--')) problems.push(`rule ${rule} contains a command-line flag`);
    }
  }
  const hooks = parsed['hooks'];
  const pre = isRecord(hooks) ? hooks['PreToolUse'] : undefined;
  const first: unknown = Array.isArray(pre) ? pre[0] : undefined;
  const inner: unknown = isRecord(first) && Array.isArray(first['hooks']) ? first['hooks'][0] : undefined;
  const command = isRecord(inner) ? inner['command'] : undefined;
  if (command !== `/bin/sh '${dir}/merge-guard.sh'`)
    problems.push('the hook command does not point at the run folder guard');
}

export interface ValidateOptions {
  readDir?: string;
  isExecutable?: (p: string) => boolean;
}

export async function validateRunFiles(dir: string, expected: RunFiles, opts: ValidateOptions = {}): Promise<void> {
  const problems: string[] = [];
  const actual = {} as Record<RunFileName, string>;
  for (const name of RUN_FILE_NAMES) {
    try {
      actual[name] = await fs.readFile(path.join(opts.readDir ?? dir, name), 'utf8');
    } catch (e) {
      problems.push(`${name} could not be read: ${(e as Error).message}`);
    }
  }
  if (problems.length > 0) throw new RunSettingsInvalidError(problems);

  for (const line of expected.exactLines) {
    if (!line.split(' ').every((t) => SAFE_TOKEN.test(t)))
      problems.push(`exact command line ${line} has an unsafe token`);
  }
  checkSettings(actual['settings.json'], dir, new Set(expected.exactLines), problems);
  for (const name of ['settings.json', 'guard-config.json', 'merge-guard.sh'] as const) {
    if (actual[name] !== expected.files[name]) problems.push(`${name} differs from what was expected`);
  }
  const guardHash = sha256(actual['merge-guard.mjs']);
  if (guardHash !== sha256(expected.files['merge-guard.mjs']))
    problems.push(`merge-guard.mjs hash ${guardHash} differs from the compiled guard`);

  const nodeMatch = /^'([^']+)' "\$HERE\/merge-guard\.mjs"/m.exec(actual['merge-guard.sh']);
  if (!nodeMatch) problems.push('merge-guard.sh does not name a node binary');
  else {
    const nodePath = nodeMatch[1] as string;
    if (opts.isExecutable !== undefined) {
      if (!opts.isExecutable(nodePath)) problems.push(`node path ${nodePath} is not executable`);
    } else {
      try {
        await fs.access(nodePath, 1);
        if (!(await fs.stat(nodePath)).isFile()) problems.push(`node path ${nodePath} is not a file`);
      } catch {
        problems.push(`node path ${nodePath} is not executable`);
      }
    }
  }
  if (problems.length > 0) throw new RunSettingsInvalidError(problems);
}
