import { realpathSync } from 'node:fs';
import path from 'node:path';
import type { CommandLineTemplate, ProfileName } from '../jobs/registry.js';
import { RunSettingsInputError } from './errors.js';

export interface RunPermissionInput {
  profile: ProfileName;
  workDir: string;
  readRoots: readonly string[];
  commandLines: readonly CommandLineTemplate[];
  values: Readonly<Record<string, string>>;
  home: string;
  defaultBranch: string;
  ionResyncScript?: string;
}

export interface PermissionRules {
  allow: string[];
  deny: string[];
  additionalDirectories: string[];
}

export const MAC_READER_DENIED_READS: readonly string[] = [
  '~/.ssh/',
  '~/.config/glab-cli/',
  '~/.claude.json',
  '~/.friday/',
  '~/Library/Application Support/Friday/',
  '~/Library/Keychains/',
];

export const INTERPRETERS: readonly string[] = [
  'python',
  'python3',
  'node',
  'npx',
  'npm',
  'yarn',
  'pnpm',
  'bun',
  'deno',
  'ruby',
  'perl',
  'php',
  'sh',
  'bash',
  'zsh',
  'osascript',
  'pip',
  'pip3',
  'uv',
  'go',
  'make',
  'swift',
  'java',
];

export const READ_ONLY_COMMANDS: readonly string[] = [
  'ls',
  'cat',
  'echo',
  'pwd',
  'head',
  'tail',
  'grep',
  'find',
  'wc',
  'which',
  'diff',
  'stat',
  'du',
  'cd',
  'less',
  'more',
  'file',
  'tree',
  'rg',
  'xxd',
  'od',
  'strings',
  'readlink',
  'realpath',
  'basename',
  'dirname',
  'env',
  'printenv',
  'id',
  'whoami',
  'uname',
  'date',
];

export const MESSAGING_DENIED_TOOLS: readonly string[] = ['SendMessage', 'ListAgents'];

const NETWORK_AND_ACCOUNT_TOOLS: readonly string[] = ['curl', 'wget', 'glab', 'gh', 'ssh', 'security'];
const READER_GIT: readonly string[] = ['log', 'show', 'diff', 'blame', 'status'];
const BUILDER_COMMANDS: readonly string[] = ['yarn', 'npm', 'npx', 'node', 'go', 'make', 'cd', 'ls', 'cat'];
const BUILDER_GIT: readonly string[] = [
  'status',
  'diff',
  'log',
  'show',
  'add',
  'commit',
  'checkout',
  'switch',
  'rebase',
  'merge',
  'fetch',
  'bundle',
];
const BUILDER_DENIED_COMMANDS: readonly string[] = ['curl', 'wget', 'sudo', 'ssh'];
const SAFE_PATH = /^\/[A-Za-z0-9_./@+-]+$/;

const bash = (cmd: string): string[] => [`Bash(${cmd})`, `Bash(${cmd} *)`];

function absoluteRule(p: string): string {
  return `/${p}/**`;
}

function realOrSame(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

function checkRulePath(label: string, p: string, homes: readonly string[]): void {
  if (!SAFE_PATH.test(p))
    throw new RunSettingsInputError(`${label} ${JSON.stringify(p)} must be an absolute path of plain characters`);
  if (path.normalize(p) !== p || p.endsWith('/'))
    throw new RunSettingsInputError(`${label} ${p} must be normalized with no trailing slash`);
  for (const denied of MAC_READER_DENIED_READS.flatMap((d) => homes.map((h) => path.join(h, d.slice(2))))) {
    const full = denied;
    const rel = path.relative(full, p);
    const inside = rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
    const parent = !path.relative(p, full).startsWith('..');
    if (inside || parent) throw new RunSettingsInputError(`${label} ${p} overlaps ${full}`);
  }
}

export function validateProfilePaths(input: RunPermissionInput): void {
  if (!path.isAbsolute(input.home)) throw new RunSettingsInputError(`home ${input.home} must be absolute`);
  const homes = [...new Set([input.home, realOrSame(input.home)])];
  const given: [string, string][] = [
    ['workDir', input.workDir],
    ...input.readRoots.map((r): [string, string] => ['read root', r]),
    ...(input.ionResyncScript === undefined
      ? []
      : ([['ionResyncScript', input.ionResyncScript]] as [string, string][])),
  ];
  for (const [label, p] of given) checkRulePath(label, p, homes);
  for (const [label, p] of given) checkRulePath(label, realOrSame(p), homes);
}

export function resolveProfilePaths(input: RunPermissionInput): RunPermissionInput {
  return {
    ...input,
    workDir: realOrSame(input.workDir),
    readRoots: input.readRoots.map(realOrSame),
    ...(input.ionResyncScript === undefined ? {} : { ionResyncScript: realOrSame(input.ionResyncScript) }),
  };
}

export function buildProfileRules(given: RunPermissionInput, exactLines: readonly string[]): PermissionRules {
  validateProfilePaths(given);
  const input = resolveProfilePaths(given);
  const exactRules = exactLines.map((l) => `Bash(${l})`);
  if (input.profile === 'mac-reader') {
    const firstTokens = new Set(exactLines.map((l) => path.basename(l.split(' ')[0] as string)));
    const allow = [
      `Read(${absoluteRule(input.workDir)})`,
      ...input.readRoots.map((r) => `Read(${absoluteRule(r)})`),
      ...READER_GIT.flatMap((sub) => bash(`git ${sub}`)),
      'Skill',
      'Agent',
      'mcp__friday',
      ...exactRules,
    ];
    const deny = [
      'Edit',
      'Write',
      'NotebookEdit',
      ...INTERPRETERS.filter((i) => !firstTokens.has(i)).flatMap(bash),
      ...READ_ONLY_COMMANDS.filter((c) => !firstTokens.has(c)).flatMap(bash),
      ...NETWORK_AND_ACCOUNT_TOOLS.flatMap(bash),
      ...bash('git push'),
      ...MESSAGING_DENIED_TOOLS,
      ...MAC_READER_DENIED_READS.map((p) => (p.endsWith('/') ? `Read(${p}**)` : `Read(${p})`)),
    ];
    return { allow, deny, additionalDirectories: [...input.readRoots] };
  }
  const work = absoluteRule(input.workDir);
  const allow = [
    `Read(${work})`,
    `Edit(${work})`,
    `Write(${work})`,
    ...input.readRoots.map((r) => `Read(${absoluteRule(r)})`),
    ...BUILDER_COMMANDS.flatMap(bash),
    ...BUILDER_GIT.flatMap((sub) => bash(`git ${sub}`)),
    ...(input.ionResyncScript === undefined ? [] : [`Bash(${input.ionResyncScript})`]),
    ...exactRules,
  ];
  const claudePaths = [
    `/${input.workDir}/**/.claude/**`,
    `/${input.workDir}/.claude/**`,
    '~/.claude*',
    '~/.claude*/**',
    '~/.claude.json',
  ];
  const deny = [
    ...bash('git push'),
    ...MESSAGING_DENIED_TOOLS,
    ...BUILDER_DENIED_COMMANDS.flatMap(bash),
    ...claudePaths.flatMap((p) => [`Edit(${p})`, `Write(${p})`]),
  ];
  return { allow, deny, additionalDirectories: [...input.readRoots] };
}

export type { CommandLineTemplate };
