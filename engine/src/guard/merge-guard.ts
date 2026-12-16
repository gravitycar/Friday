import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type GuardProfile = 'mac-reader' | 'bartleby-builder';

export interface GuardPassThrough {
  tool: 'Bash' | 'Read';
  value: string;
}

export interface GuardConfig {
  version: 1;
  profile: GuardProfile;
  workDir: string;
  readRoots: readonly string[];
  exactCommands: readonly string[];
  defaultBranches: readonly string[];
  probePassThrough?: readonly GuardPassThrough[];
}

export interface HookInput {
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  cwd?: string;
}

export interface CheckContext {
  currentBranch?: () => string | null;
}

const gitSub = (sub: string): RegExp => new RegExp(`\\bgit\\b((?:\\s+(?:-[cC]\\s+\\S+|--\\S+))*)\\s+${sub}\\b(.*)$`);

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function normalize(command: string): { spaced: string; unquoted: string } {
  const spaced = ` ${command.replace(/\s+/g, ' ')} `;
  return { spaced, unquoted: spaced.replace(/["']/g, '') };
}

export function checkAlwaysOn(
  command: string,
  cfg: Pick<GuardConfig, 'defaultBranches'>,
  ctx: CheckContext = {},
): string | null {
  const { spaced: c, unquoted } = normalize(command);

  if (/\bglab\s+mr\s+(merge|accept)\b/.test(c))
    return 'Friday never merges an MR: `glab mr merge` is blocked. Mike merges by hand.';
  if (/\bmerge_requests\/[^\s/]+\/merge\b(?!_)/.test(c))
    return 'Friday never merges an MR: the GitLab merge endpoint is blocked.';
  if (/merge_when_pipeline_succeeds|auto_merge|--auto-merge\b|--when-pipeline-succeeds\b/.test(c))
    return 'Friday never sets an MR to merge automatically.';
  if (/\bglab\s+mr\s+approve\b/.test(c)) return 'Friday never approves an MR: `glab mr approve` is blocked.';
  if (/\bmerge_requests\/[^\s/]+\/approve\b/.test(c))
    return 'Friday never approves an MR: the GitLab approve endpoint is blocked.';
  if (/\bglab\s+mr\s+close\b/.test(c)) return 'Friday never closes an MR: `glab mr close` is blocked.';
  if (/state_event["']?\s*[:=]\s*["']?close\b/.test(c))
    return 'Friday never closes an MR: setting state_event to close is blocked.';

  const push = gitSub('push').exec(unquoted);
  if (push) {
    const rest = push[2] ?? '';
    if (/\s--(all|mirror)\b/.test(rest)) return 'Pushing every branch is blocked: it can push to a default branch.';
    for (const b of cfg.defaultBranches) {
      const re = new RegExp(`(\\s|:|\\+|refs/heads/)${escapeRe(b)}(\\s|$|;|&|\\|)`);
      if (re.test(rest)) return `Pushing to ${b} is blocked. Mike merges to the default branch by hand.`;
    }
    const positional = (rest.split(/[;&|]/)[0] ?? '')
      .trim()
      .split(' ')
      .filter((t) => t && !t.startsWith('-'));
    if (positional.length <= 1 && ctx.currentBranch) {
      const branch = ctx.currentBranch();
      if (branch && cfg.defaultBranches.includes(branch))
        return `You are on ${branch}; pushing it is blocked. Mike merges to the default branch by hand.`;
    }
  }
  return null;
}

export function checkAgent(command: string): string | null {
  const { spaced: c, unquoted } = normalize(command);
  if (gitSub('push').test(unquoted)) return 'Friday agents never push. Friday pushes your work itself.';
  if (/\bgit\b(\s+\S+)*\s+-c\s+(alias|core\.sshCommand|core\.hooksPath|credential)/i.test(unquoted))
    return 'Friday agents may not override git aliases, hooks, ssh or credentials.';
  if (/(^|[\s;&|(`$])glab(\s|$)/.test(c))
    return "Friday agents read GitLab with the gitlab_read tool and act with Friday's action tools.";
  if (/\bcurl\b.*gitlab/i.test(c))
    return "Friday agents reach GitLab only through the gitlab_read tool and Friday's action tools.";
  return null;
}

export function checkHistory(command: string): string | null {
  const { unquoted } = normalize(command);
  const commit = gitSub('commit').exec(unquoted);
  if (commit && /\s--amend\b/.test(commit[2] ?? '')) return 'Friday agents never amend: make a new commit.';
  if (
    gitSub('(rebase|filter-branch|filter-repo|replace)').test(unquoted) ||
    /\bgit\b.*\sreset\s+--hard\b/.test(unquoted)
  )
    return 'Friday agents never rewrite history: make a new commit.';
  return null;
}

export function tokenizeSimple(command: string): { tokens: string[] } | { refused: string } {
  if (/[$`\n\r]/.test(command)) return { refused: 'the command uses $, a backtick or a line break' };
  const tokens: string[] = [];
  let cur = '';
  let inToken = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command.charAt(i);
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === '\\') {
        i++;
        if (i >= command.length) return { refused: 'the command ends inside a quote' };
        cur += command.charAt(i);
      } else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === '\\') {
      i++;
      if (i >= command.length) return { refused: 'the command ends with a backslash' };
      cur += command.charAt(i);
      inToken = true;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      if (inToken) tokens.push(cur);
      cur = '';
      inToken = false;
      continue;
    }
    if (';&|<>(){}*?['.includes(ch)) return { refused: `the command uses the shell character ${ch}` };
    if (ch === '~' && !inToken) return { refused: 'the command uses a leading ~' };
    cur += ch;
    inToken = true;
  }
  if (quote) return { refused: 'the command ends inside a quote' };
  if (inToken) tokens.push(cur);
  return { tokens };
}

const READER_SUBCOMMANDS: readonly string[] = ['log', 'show', 'diff', 'blame', 'status'];
const REFUSED_LONG_OPTIONS: readonly string[] = [
  '--no-index',
  '--output',
  '--contents',
  '--git-dir',
  '--work-tree',
  '--ext-diff',
  '--textconv',
  '--ignore-revs-file',
];

function insideDir(candidate: string, root: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function realpathOfPrefix(p: string): string {
  let existing = p;
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(existing), ...rest);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw e;
      const parent = path.dirname(existing);
      if (parent === existing) return p;
      rest.unshift(path.basename(existing));
      existing = parent;
    }
  }
}

function resolveAgainst(base: string, p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return path.resolve(base, p);
}

function needsPathCheck(p: string): boolean {
  return p.startsWith('/') || p.startsWith('~') || p.split('/').includes('..');
}

function checkPathInside(p: string, cwd: string, roots: readonly string[], what: string): string | null {
  const real = realpathOfPrefix(resolveAgainst(cwd, p));
  if (roots.some((r) => insideDir(real, r))) return null;
  return `${what} ${p} is outside the review folder.`;
}

export function checkReaderBash(command: string, cwd: string, cfg: GuardConfig): string | null {
  const trimmed = command.trim();
  if (cfg.exactCommands.includes(trimmed)) return null;
  const tok = tokenizeSimple(trimmed);
  if ('refused' in tok) return `Reviews may run only one plain read-only git command: ${tok.refused}.`;
  const { tokens } = tok;
  if (tokens[0] !== 'git' || !READER_SUBCOMMANDS.includes(tokens[1] ?? ''))
    return `Reviews may run only git ${READER_SUBCOMMANDS.join(', ')} and the job's own command line.`;
  if (!cwd) return 'The command has no working folder, so its paths cannot be checked.';
  const workDir = cfg.workDir;
  if (!insideDir(realpathOfPrefix(path.resolve(cwd)), workDir))
    return 'The working folder is outside the review folder.';

  let afterDashes = false;
  for (const t of tokens.slice(2)) {
    if (!afterDashes && t === '--') {
      afterDashes = true;
      continue;
    }
    let pathLike: string | null = null;
    if (!afterDashes && t.startsWith('-')) {
      const eq = t.indexOf('=');
      const name = eq === -1 ? t : t.slice(0, eq);
      if (name.startsWith('--')) {
        const bare = name.slice(2);
        const hit = REFUSED_LONG_OPTIONS.find((o) => o === name || (bare.length >= 2 && o.startsWith(name)));
        if (hit) return `Reviews may not use the git option ${hit}.`;
      } else {
        const bundled = /^-([A-Za-z]*)([CcOS])/.exec(name);
        const letter = bundled?.[2];
        if (letter && (letter !== 'S' || tokens[1] === 'blame'))
          return `Reviews may not use the git option -${letter}.`;
      }
      if (eq !== -1) pathLike = t.slice(eq + 1);
    } else pathLike = t;
    if (pathLike !== null && needsPathCheck(pathLike)) {
      const reason = checkPathInside(pathLike, cwd, [workDir], 'The path');
      if (reason) return reason;
    }
  }
  return null;
}

function staticPrefix(pattern: string): string {
  const at = pattern.search(/[*?[{]/);
  return at === -1 ? pattern : pattern.slice(0, at);
}

export function checkReaderPath(
  tool: 'Read' | 'Grep' | 'Glob',
  input: Record<string, unknown>,
  cwd: string,
  cfg: GuardConfig,
): string | null {
  const key = tool === 'Read' ? 'file_path' : 'path';
  const raw = input[key];
  if (tool === 'Read' && typeof raw !== 'string') return 'The Read call has no file path.';
  if (raw !== undefined && typeof raw !== 'string') return `The ${tool} call has a path that is not text.`;
  const base = cwd || cfg.workDir;
  const target = raw ?? base;
  const reason = checkPathInside(target, base, cfg.readRoots, 'The path');
  if (reason) return reason;
  if (tool === 'Glob') {
    const pattern = input['pattern'];
    if (typeof pattern === 'string' && needsPathCheck(pattern)) {
      const prefix = staticPrefix(pattern);
      const anchor = resolveAgainst(path.resolve(base, target), prefix === '' ? '.' : prefix);
      const real = realpathOfPrefix(anchor);
      if (!cfg.readRoots.some((r) => insideDir(real, r)))
        return `The glob pattern ${pattern} reaches outside the review folder.`;
    }
  }
  return null;
}

function passesThrough(p: GuardPassThrough, tool: string | undefined, toolInput: Record<string, unknown>): boolean {
  if (p.tool !== tool) return false;
  return toolInput[tool === 'Bash' ? 'command' : 'file_path'] === p.value;
}

export function checkToolCall(input: HookInput, cfg: GuardConfig, ctx: CheckContext = {}): string | null {
  const tool = input.tool_name;
  const toolInput = input.tool_input ?? {};
  const cwd = typeof input.cwd === 'string' ? input.cwd : '';
  if (cfg.probePassThrough?.some((p) => passesThrough(p, tool, toolInput))) return null;
  if (tool === 'Bash') {
    const command = toolInput['command'];
    if (typeof command !== 'string') throw new Error('Bash tool call has no command');
    const always = checkAlwaysOn(command, cfg, ctx);
    if (always) return always;
    const agent = checkAgent(command);
    if (agent) return agent;
    if (cfg.profile === 'mac-reader') {
      const history = checkHistory(command);
      if (history) return history;
      return checkReaderBash(command, cwd, cfg);
    }
    return null;
  }
  if ((tool === 'Read' || tool === 'Grep' || tool === 'Glob') && cfg.profile === 'mac-reader')
    return checkReaderPath(tool, toolInput, cwd, cfg);
  return null;
}

function branchIn(cwd: string | undefined): string | null {
  if (!cwd) return null;
  const r = spawnSync('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8', timeout: 5000 });
  return r.status === 0 ? r.stdout.trim() : null;
}

const CONFIG_KEYS = ['version', 'profile', 'workDir', 'readRoots', 'exactCommands', 'defaultBranches'];
const OPTIONAL_CONFIG_KEYS = ['probePassThrough'];

function parsePassThrough(value: unknown): GuardPassThrough[] {
  if (!Array.isArray(value)) throw new Error('guard config probePassThrough must be a list');
  return value.map((entry: unknown) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry))
      throw new Error('guard config probePassThrough entries must be objects');
    const e = entry as Record<string, unknown>;
    if (Object.keys(e).sort().join(',') !== 'tool,value')
      throw new Error('guard config probePassThrough entries must hold only tool and value');
    if (e['tool'] !== 'Bash' && e['tool'] !== 'Read')
      throw new Error('guard config probePassThrough tool must be Bash or Read');
    if (typeof e['value'] !== 'string' || e['value'] === '')
      throw new Error('guard config probePassThrough value must be a non-empty string');
    return { tool: e['tool'], value: e['value'] };
  });
}

function stringArray(value: unknown, name: string, nonEmpty: boolean): string[] {
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string'))
    throw new Error(`guard config ${name} must be a list of strings`);
  if (nonEmpty && value.length === 0) throw new Error(`guard config ${name} must not be empty`);
  return value as string[];
}

export function parseGuardConfig(text: string): GuardConfig {
  const raw: unknown = JSON.parse(text);
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('guard config must be an object');
  const obj = raw as Record<string, unknown>;
  for (const k of Object.keys(obj))
    if (!CONFIG_KEYS.includes(k) && !OPTIONAL_CONFIG_KEYS.includes(k))
      throw new Error(`guard config has an unknown key: ${k}`);
  for (const k of CONFIG_KEYS) if (!(k in obj)) throw new Error(`guard config is missing ${k}`);
  if (obj['version'] !== 1) throw new Error('guard config version must be 1');
  const profile = obj['profile'];
  if (profile !== 'mac-reader' && profile !== 'bartleby-builder')
    throw new Error('guard config profile is not recognised');
  const workDir = obj['workDir'];
  if (typeof workDir !== 'string' || !path.isAbsolute(workDir))
    throw new Error('guard config workDir must be an absolute path');
  const readRoots = stringArray(obj['readRoots'], 'readRoots', true);
  if (readRoots.some((r) => !path.isAbsolute(r))) throw new Error('guard config readRoots must be absolute paths');
  return {
    version: 1,
    profile,
    workDir,
    readRoots,
    exactCommands: stringArray(obj['exactCommands'], 'exactCommands', false),
    defaultBranches: stringArray(obj['defaultBranches'], 'defaultBranches', true),
    ...('probePassThrough' in obj ? { probePassThrough: parsePassThrough(obj['probePassThrough']) } : {}),
  };
}

async function readStdin(): Promise<string> {
  let raw = '';
  for await (const chunk of process.stdin) raw += String(chunk);
  return raw;
}

export async function main(argv: string[]): Promise<number> {
  try {
    const configPath = argv[0];
    if (!configPath) throw new Error('no guard config path was given');
    const cfg = parseGuardConfig(fs.readFileSync(configPath, 'utf8'));
    const parsed: unknown = JSON.parse(await readStdin());
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
      throw new Error('hook input must be an object');
    const input = parsed as HookInput;
    const reason = checkToolCall(input, cfg, { currentBranch: () => branchIn(input.cwd) });
    process.stdout.write(
      reason
        ? JSON.stringify({
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: reason,
            },
          })
        : '{}',
    );
    return 0;
  } catch (e) {
    process.stderr.write(`Friday's merge guard failed: ${(e as Error).message}\n`);
    return 2;
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) process.exitCode = await main(process.argv.slice(2));
