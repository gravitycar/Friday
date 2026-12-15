import fs from 'node:fs';
import path from 'node:path';
import { runCommand, type ExecResult } from '../../src/exec.js';
import { appSupportDir } from '../../src/paths.js';
import { renderLauncher } from '../../src/service/launcher.js';
import { domain } from '../../src/service/launchd.js';
import type { RetireDeps } from '../../scripts/retire-poc/deps.js';
import { makeFakePoc, type FakePoc } from './fake-poc.js';
import { FakeSystem } from './fake-system.js';
import { tempRoot } from './temp-root.js';

export const STAMP = '202612150900';
export const PLIST_LABELS = ['com.mike.friday.pipeline-watch', 'com.mike.friday.rebase'] as const;
export const TOKEN_TEXT = 'sc-token-do-not-read-0000';

export function result(code: number, stdout = '', stderr = ''): ExecResult {
  return { code, signal: null, stdout, stderr, timedOut: false, aborted: false, overflowed: false };
}

export function writeReport(
  verdict: string,
  body: string,
  stamp: string = STAMP,
  json: Record<string, unknown> = {},
): string {
  const dir = path.join(appSupportDir(), 'acceptance', stamp);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify({ verdict, ...json }));
  fs.writeFileSync(path.join(dir, 'report.md'), body);
  return dir;
}

const GIT_ENV = (home: string): NodeJS.ProcessEnv => ({
  PATH: process.env['PATH'],
  HOME: home,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@example.test',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@example.test',
});

export async function gitIn(dir: string, args: string[], home: string): Promise<string> {
  const r = await runCommand('git', ['-C', dir, ...args], { env: GIT_ENV(home) });
  if (r.code !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}

export interface RetireRig {
  sys: FakeSystem;
  d: RetireDeps;
  poc: FakePoc;
  calls: string[];
  events: string[];
  home: string;
  pocHome: string;
  mapsRoot: string;
  claudeDir: string;
  clones: { ion: string; roost: string };
  worktrees: Map<string, string[]>;
  mikeWorktree: string;
  swiftbarDir: string;
  out: string[];
  pgrepOut: string;
  tokenReads: string[];
  claudeCode: number;
  claudeText: string;
  realMapsGit: boolean;
  writePlist(label: string, pocHome?: string): string;
}

export interface RigOptions {
  pocHome?: string;
  otherSwiftbarFile?: boolean;
  secondMarketplacePlugin?: boolean;
  noPlugin?: boolean;
}

function plistXml(label: string, pocHome: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>Label</key><string>${label}</string><key>EnvironmentVariables</key><dict><key>FRIDAY_HOME</key><string>${pocHome}</string></dict><key>ProgramArguments</key><array><string>/bin/echo</string></array></dict></plist>\n`;
}

export function makeRig(opts: RigOptions = {}): RetireRig {
  tempRoot();
  const sys = new FakeSystem();
  const poc = makeFakePoc(sys.home);
  const home = sys.home;
  const pocHome = opts.pocHome ?? path.join(home, '.friday');
  const mapsRoot = path.join(home, 'projects', 'mike_agentic_programming_system');
  const claudeDir = path.join(home, '.claude');
  const clones = { ion: path.join(home, 'metarouter', 'ion'), roost: path.join(home, 'metarouter', 'roost') };
  const swiftbarDir = path.join(pocHome, 'swiftbar');

  fs.mkdirSync(path.join(pocHome, 'logs'), { recursive: true });
  fs.mkdirSync(path.join(pocHome, 'locks'), { recursive: true });
  fs.writeFileSync(path.join(pocHome, 'state.db'), 'db');
  fs.writeFileSync(path.join(pocHome, 'state.db-wal'), 'wal');
  fs.writeFileSync(path.join(pocHome, 'logs', 'run.log'), 'log');
  fs.writeFileSync(
    path.join(pocHome, 'config.json'),
    JSON.stringify({ projects: [{ clone: clones.ion }, { clone: '~/metarouter/roost' }] }),
  );
  fs.writeFileSync(path.join(pocHome, 'shortcut-token'), TOKEN_TEXT, { mode: 0o000 });
  fs.mkdirSync(swiftbarDir, { recursive: true });
  fs.symlinkSync(path.join(poc.pocDir, 'inbox', 'friday.1m.sh'), path.join(swiftbarDir, 'friday.1m.sh'));
  if (opts.otherSwiftbarFile) fs.writeFileSync(path.join(swiftbarDir, 'other.5m.sh'), '#!/bin/sh\necho other\n');
  sys.swiftbarDir = swiftbarDir;

  fs.mkdirSync(path.join(mapsRoot, '.claude-plugin'), { recursive: true });
  const names = opts.secondMarketplacePlugin ? ['friday', 'other'] : ['friday'];
  fs.writeFileSync(
    path.join(mapsRoot, '.claude-plugin', 'marketplace.json'),
    JSON.stringify({ plugins: names.map((name) => ({ name })) }),
  );

  const pluginsDir = path.join(claudeDir, 'plugins');
  fs.mkdirSync(path.join(pluginsDir, 'data', 'friday-mike-maps'), { recursive: true });
  fs.mkdirSync(path.join(pluginsDir, 'data', 'friday-inline'), { recursive: true });
  fs.mkdirSync(path.join(pluginsDir, 'data', 'other-plugin'), { recursive: true });
  fs.writeFileSync(
    path.join(pluginsDir, 'installed_plugins.json'),
    JSON.stringify({ plugins: opts.noPlugin ? {} : { 'friday@mike-maps': [{}], 'keep@elsewhere': [{}] } }),
  );
  fs.writeFileSync(
    path.join(claudeDir, 'settings.json'),
    JSON.stringify({
      enabledPlugins: { 'friday@mike-maps': false, 'keep@elsewhere': true },
      extraKnownMarketplaces: { 'mike-maps': {}, other: {} },
      hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: '/usr/bin/true' }] }] },
    }),
  );

  fs.mkdirSync(appSupportDir(), { recursive: true });
  fs.writeFileSync(
    path.join(appSupportDir(), 'install.json'),
    JSON.stringify({
      version: 1,
      label: 'x',
      plist: 'x',
      node: 'x',
      repo_root: 'x',
      command: path.join(home, '.local', 'bin', 'friday'),
      poc_bin: poc.pocBin,
      path_env: 'x',
      installed_at: 'x',
    }),
  );

  const command = path.join(home, '.local', 'bin', 'friday');
  fs.rmSync(command);
  fs.writeFileSync(
    command,
    renderLauncher({ nodePath: process.execPath, cliPath: '/fake/engine/dist/src/cli/main.js', pocBin: poc.pocBin }),
    { mode: 0o755 },
  );

  const agents = path.join(home, 'Library', 'LaunchAgents');
  fs.mkdirSync(agents, { recursive: true });

  const mikeWorktree = path.join(home, 'mike-worktrees', 'ion-feature');
  const worktrees = new Map<string, string[]>([
    [
      clones.ion,
      [
        clones.ion,
        path.join(pocHome, 'worktrees', 'ion', 'a'),
        path.join(pocHome, 'worktrees', 'ion', 'b'),
        mikeWorktree,
      ],
    ],
    [clones.roost, [clones.roost]],
  ]);

  const calls: string[] = [];
  const events: string[] = [];
  const out: string[] = [];
  const rig = {
    sys,
    poc,
    calls,
    events,
    home,
    pocHome,
    mapsRoot,
    claudeDir,
    clones,
    worktrees,
    mikeWorktree,
    swiftbarDir,
    out,
    pgrepOut: '',
    tokenReads: [] as string[],
    claudeCode: 0,
    claudeText: '',
    realMapsGit: false,
  } as unknown as RetireRig;

  rig.writePlist = (label: string, h: string = pocHome): string => {
    const file = path.join(agents, `${label}.plist`);
    fs.writeFileSync(file, plistXml(label, h));
    sys.loaded.add(`${domain(sys.deps().uid)}/${label}`);
    return file;
  };
  for (const label of PLIST_LABELS) rig.writePlist(label);

  const run: RetireDeps['run'] = async (cmd, args, o) => {
    calls.push(`${cmd} ${args.join(' ')}`);
    if (cmd === '/bin/launchctl' && args[0] === 'list') {
      const labels = [...sys.loaded].map((k) => k.split('/')[2] ?? '');
      return result(0, labels.map((l) => `123\t0\t${l}`).join('\n'));
    }
    if (cmd === '/bin/launchctl' && args[0] === 'bootout') {
      const label = String(args[1]).split('/')[2] ?? '';
      events.push(`bootout ${label} plist-present=${fs.existsSync(path.join(agents, `${label}.plist`))}`);
    }
    if (cmd === 'pgrep') return rig.pgrepOut === '' ? result(1) : result(0, rig.pgrepOut);
    if (cmd === '/usr/bin/pkill') {
      events.push('pkill');
      return result(1);
    }
    if (cmd === 'defaults' && args[0] === 'delete') {
      events.push('defaults-delete');
      sys.swiftbarDir = null;
      return result(0);
    }
    if (cmd.endsWith('claude') && args[0] === 'plugin') {
      events.push(`claude ${args.slice(0, 3).join(' ')} home-present=${fs.existsSync(pocHome)}`);
      if (rig.claudeCode !== 0) return result(rig.claudeCode, '', rig.claudeText);
      if (args[1] === 'uninstall') {
        const f = path.join(pluginsDir, 'installed_plugins.json');
        const body = JSON.parse(fs.readFileSync(f, 'utf8')) as { plugins: Record<string, unknown> };
        delete body.plugins['friday@mike-maps'];
        fs.writeFileSync(f, JSON.stringify(body));
      }
      if (args[1] === 'marketplace') {
        const f = path.join(claudeDir, 'settings.json');
        const body = JSON.parse(fs.readFileSync(f, 'utf8')) as {
          enabledPlugins: Record<string, unknown>;
          extraKnownMarketplaces: Record<string, unknown>;
        };
        delete body.extraKnownMarketplaces['mike-maps'];
        delete body.enabledPlugins['friday@mike-maps'];
        fs.writeFileSync(f, JSON.stringify(body));
      }
      return result(0);
    }
    if (cmd === 'git' && args[0] === '-C') {
      const root = String(args[1]);
      if (rig.realMapsGit && root === mapsRoot) return runCommand('git', args, { ...o, env: GIT_ENV(home) });
      const sub = args.slice(2);
      const list = worktrees.get(root);
      if (list === undefined) throw new Error(`unscripted git in ${root}: ${sub.join(' ')}`);
      if (sub[0] === 'worktree' && sub[1] === 'list') {
        return result(0, list.map((p) => `worktree ${p}\nHEAD abc\nbranch refs/heads/x\n`).join('\n'));
      }
      if (sub[0] === 'worktree' && sub[1] === 'remove') {
        events.push(`worktree-remove home-present=${fs.existsSync(pocHome)}`);
        worktrees.set(
          root,
          list.filter((p) => p !== sub[3]),
        );
        return result(0);
      }
      if (sub[0] === 'worktree' && sub[1] === 'prune') {
        events.push(`worktree-prune ${root}`);
        return result(0);
      }
      throw new Error(`unscripted git ${sub.join(' ')}`);
    }
    return sys.run(cmd, args);
  };

  const d: RetireDeps = {
    home,
    uid: sys.deps().uid,
    run,
    call: sys.deps().call,
    tokens: {
      read: (name) => {
        rig.tokenReads.push(String(name));
        return Promise.resolve('present');
      },
    },
    service: () => sys.deps({ run, claudeBin: '/fake/claude' }),
    sshHost: () => Promise.resolve('bartleby.test'),
    now: () => new Date('2026-12-15T12:00:00.000Z'),
    out: (line) => out.push(line),
  };
  rig.d = d;
  return rig;
}

export async function initMapsRepo(rig: RetireRig): Promise<{ origin: string }> {
  const { mapsRoot, home } = rig;
  const origin = path.join(home, 'maps-origin.git');
  fs.mkdirSync(origin);
  await gitIn(origin, ['init', '--bare', '-b', 'main'], home);
  fs.writeFileSync(path.join(mapsRoot, '.gitignore'), 'dist/\n');
  fs.writeFileSync(path.join(mapsRoot, 'package.json'), JSON.stringify({ scripts: { test: 'x' } }));
  await gitIn(mapsRoot, ['init', '-b', 'main'], home);
  await gitIn(mapsRoot, ['add', '-A'], home);
  await gitIn(mapsRoot, ['commit', '-m', 'init'], home);
  await gitIn(mapsRoot, ['remote', 'add', 'origin', origin], home);
  await gitIn(mapsRoot, ['push', '-u', 'origin', 'main'], home);
  rig.realMapsGit = true;
  return { origin };
}

export async function mergeRemoval(rig: RetireRig, origin: string, pullHere: boolean): Promise<void> {
  const other = path.join(rig.home, 'maps-other');
  await runCommand('git', ['clone', '-q', origin, other], { env: GIT_ENV(rig.home) });
  await gitIn(other, ['rm', '-rq', 'plugins/friday', '.claude-plugin'], rig.home);
  await gitIn(other, ['commit', '-m', 'remove friday'], rig.home);
  await gitIn(other, ['push', 'origin', 'main'], rig.home);
  if (pullHere) await gitIn(rig.mapsRoot, ['pull', '-q'], rig.home);
}
