import { EngineApiError } from '../api/client.js';
import type { EngineStatus } from '../api/generated/contract-types.js';
import { logsDir } from '../paths.js';
import { LABEL, serviceState, type ServiceState } from '../service/launchd.js';
import type { CliDeps } from './cli.js';

export const STOP_TIMEOUT_MS = 30_000;
export const STOP_WARNING = 'Stopping ends every running agent; their tasks go to Friday Needs Me.';

function localTime(iso: string): string {
  return new Date(iso).toLocaleString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

export function formatStatus(s: EngineStatus, svc: ServiceState | null, settingsProblem: string | null): string[] {
  const state = {
    running: 'running',
    paused: 'paused',
    stopped: 'stopped',
    paused_usage:
      s.usage_paused_until === null ? 'paused for usage' : `paused for usage until ${localTime(s.usage_paused_until)}`,
  }[s.state];
  const lines = [
    `Friday engine: ${state}`,
    `Needs you: ${s.needs_me_count}`,
    `Running agents: Mac ${s.running.mac}, Bartleby ${s.running.bartleby}`,
    `Controls: ${s.controls.length === 0 ? 'none' : s.controls.join(', ')}`,
  ];
  if (svc !== null) {
    if (!svc.loaded) lines.push(`Service: ${LABEL}, not loaded`);
    else if (svc.pid === null) lines.push(`Service: ${LABEL}, loaded, no process`);
    else lines.push(`Service: ${LABEL}, pid ${svc.pid}`);
  }
  if (settingsProblem !== null) lines.push(`Engine settings: ${settingsProblem}`);
  lines.push(`Logs: ${logsDir()}`);
  return lines;
}

function callOpts(deps: CliDeps, timeoutMs?: number) {
  return {
    ...(deps.socketPath === undefined ? {} : { socketPath: deps.socketPath }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
}

export async function settingsProblemOf(deps: CliDeps): Promise<string | null> {
  try {
    await deps.call('settings.get', {}, callOpts(deps));
    return null;
  } catch (e) {
    if (e instanceof EngineApiError) return e.message;
    throw e;
  }
}

export async function statusCommand(deps: CliDeps, json: boolean): Promise<number> {
  const status = await deps.call('engine.status', {}, callOpts(deps));
  if (json) {
    deps.io.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
    return 0;
  }
  const svc = await serviceState(deps.service());
  const problem = await settingsProblemOf(deps);
  for (const line of formatStatus(status, svc, problem)) deps.io.stdout.write(`${line}\n`);
  return 0;
}

export async function controlCommand(deps: CliDeps, which: 'pause' | 'resume' | 'stop'): Promise<number> {
  let status: EngineStatus;
  if (which === 'stop') {
    deps.io.stdout.write(`${STOP_WARNING}\n`);
    status = await deps.call('engine.stop', {}, callOpts(deps, STOP_TIMEOUT_MS));
  } else if (which === 'pause') {
    status = await deps.call('engine.pause', {}, callOpts(deps));
  } else {
    status = await deps.call('engine.resume', {}, callOpts(deps));
  }
  for (const line of formatStatus(status, null, null)) deps.io.stdout.write(`${line}\n`);
  return 0;
}
