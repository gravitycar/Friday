import path from 'node:path';
import { engineStderrLogPath, engineStdoutLogPath } from '../paths.js';
import type { ServiceDeps } from './install.js';

export const LABEL = 'com.gravitycar.friday.engine';
export const THROTTLE_INTERVAL_S = 30;
export const EXIT_TIMEOUT_S = 30;

const LAUNCHCTL = '/bin/launchctl';
const LAUNCHCTL_TIMEOUT_MS = 15_000;
const NOT_LOADED_CODES = [3, 113];
const BOOTOUT_POLL_MS = 100;
const BOOTOUT_WAIT_MS = 5_000;

export class LaunchctlError extends Error {}

export function plistPath(home: string): string {
  return path.join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`);
}

export function domain(uid: number): string {
  return `gui/${uid}`;
}

export function servicePath(home: string, nodePath: string, claudeBin: string): string {
  const dirs = [
    path.dirname(nodePath),
    path.dirname(claudeBin),
    path.join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ];
  return [...new Set(dirs)].join(':');
}

export function xmlEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export interface PlistInput {
  nodePath: string;
  repoRoot: string;
  home: string;
  pathEnv: string;
}

export function renderPlist(p: PlistInput): string {
  const e = xmlEscape;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${e(LABEL)}</string>
  <key>ProgramArguments</key>
  <array><string>${e(p.nodePath)}</string><string>${e(path.join(p.repoRoot, 'engine', 'dist', 'src', 'main.js'))}</string></array>
  <key>WorkingDirectory</key><string>${e(path.join(p.repoRoot, 'engine'))}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>${THROTTLE_INTERVAL_S}</integer>
  <key>ExitTimeOut</key><integer>${EXIT_TIMEOUT_S}</integer>
  <key>ProcessType</key><string>Standard</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${e(p.pathEnv)}</string>
    <key>HOME</key><string>${e(p.home)}</string>
    <key>LANG</key><string>en_US.UTF-8</string>
  </dict>
  <key>StandardOutPath</key><string>${e(engineStdoutLogPath())}</string>
  <key>StandardErrorPath</key><string>${e(engineStderrLogPath())}</string>
</dict>
</plist>
`;
}

export interface ServiceState {
  loaded: boolean;
  pid: number | null;
  lastExit: number | null;
}

type RunDeps = Pick<ServiceDeps, 'run' | 'uid'>;

function describeFailure(args: readonly string[], code: number, stderr: string): string {
  return `launchctl ${args.join(' ')} exited ${code}: ${stderr.trim()}`;
}

async function launchctl(d: RunDeps, args: readonly string[]) {
  return d.run(LAUNCHCTL, args, { timeoutMs: LAUNCHCTL_TIMEOUT_MS });
}

export async function serviceState(d: RunDeps, label: string = LABEL): Promise<ServiceState> {
  const r = await launchctl(d, ['print', `${domain(d.uid)}/${label}`]);
  if (r.code !== 0) return { loaded: false, pid: null, lastExit: null };
  const pid = /^\s*pid = (\d+)\s*$/m.exec(r.stdout);
  const exit = /^\s*last exit code = (-?\d+)\s*$/m.exec(r.stdout);
  return {
    loaded: true,
    pid: pid?.[1] === undefined ? null : Number(pid[1]),
    lastExit: exit?.[1] === undefined ? null : Number(exit[1]),
  };
}

export async function bootstrap(d: ServiceDeps, plist: string): Promise<void> {
  const args = ['bootstrap', domain(d.uid), plist];
  const r = await launchctl(d, args);
  if (r.code !== 0) throw new LaunchctlError(describeFailure(args, r.code, r.stderr));
}

export async function bootout(d: ServiceDeps, label: string): Promise<void> {
  const args = ['bootout', `${domain(d.uid)}/${label}`];
  const r = await launchctl(d, args);
  if (r.code !== 0 && !NOT_LOADED_CODES.includes(r.code)) {
    throw new LaunchctlError(describeFailure(args, r.code, r.stderr));
  }
  for (let waited = 0; waited <= BOOTOUT_WAIT_MS; waited += BOOTOUT_POLL_MS) {
    if (!(await serviceState(d, label)).loaded) return;
    await d.sleep(BOOTOUT_POLL_MS);
  }
  throw new LaunchctlError(`${label} is still loaded ${BOOTOUT_WAIT_MS / 1000} s after bootout.`);
}

export async function kickstart(d: ServiceDeps): Promise<void> {
  const args = ['kickstart', `${domain(d.uid)}/${LABEL}`];
  const r = await launchctl(d, args);
  if (r.code !== 0) throw new LaunchctlError(describeFailure(args, r.code, r.stderr));
}
