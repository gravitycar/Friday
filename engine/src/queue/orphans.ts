import type { Logger } from '../log.js';

export interface ProcInfo {
  pid: number;
  pgid: number;
  command: string;
  args?: string;
}

export interface OrphanDeps {
  list(): Promise<ProcInfo[]>;
  kill(target: number, signal: NodeJS.Signals): void;
  sleep(ms: number): Promise<void>;
}

export interface OrphanRun {
  task: string;
  run: number;
  runKey: string;
  pid: number | null;
}

export interface OrphanResult {
  ended: number[];
  survivors: number[];
  signal: 'SIGTERM' | 'SIGKILL' | null;
}

export const ORPHAN_POLL_MS = 250;
export const ORPHAN_GRACE_MS = 5000;
export const ORPHAN_SETTLE_MS = 500;

const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(.*)$/;

export function parsePs(text: string): ProcInfo[] {
  const out: ProcInfo[] = [];
  for (const line of text.split('\n')) {
    const m = PS_LINE.exec(line);
    if (m) out.push({ pid: Number(m[1]), pgid: Number(m[2]), command: m[3] as string });
  }
  return out;
}

export function carriesTag(command: string, runKey: string, argsLength = 0): boolean {
  const token = `FRIDAY_RUN=${runKey}`;
  let from = argsLength;
  for (;;) {
    const at = command.indexOf(token, from);
    if (at < 0) return false;
    const before = at === 0 ? ' ' : (command[at - 1] as string);
    const after = at + token.length >= command.length ? ' ' : (command[at + token.length] as string);
    if (/\s/.test(before) && /\s/.test(after)) return true;
    from = at + 1;
  }
}

const matches = (p: ProcInfo, runKey: string): boolean => carriesTag(p.command, runKey, p.args?.length ?? 0);

export async function endLeftoverAgents(run: OrphanRun, deps: OrphanDeps, log: Logger): Promise<OrphanResult> {
  const first = await deps.list();
  const leader = run.pid === null ? undefined : first.find((p) => p.pid === run.pid);
  const leaderMatches = leader !== undefined && matches(leader, run.runKey);
  if (leader !== undefined && !leaderMatches) {
    log.warn('the recorded agent pid now belongs to another process; not signalled', {
      task: run.task,
      run: run.run,
      pid: run.pid,
    });
  }
  const groupId = leader !== undefined && leaderMatches && leader.pgid === leader.pid ? leader.pid : null;

  const targets = (list: readonly ProcInfo[]): number[] => {
    const pids = new Set<number>();
    for (const p of list) {
      if (p.pid === process.pid) continue;
      if (matches(p, run.runKey)) pids.add(p.pid);
      else if (groupId !== null && p.pgid === groupId) pids.add(p.pid);
    }
    return [...pids].sort((a, b) => a - b);
  };
  const signalAll = (list: readonly ProcInfo[], sig: NodeJS.Signals): void => {
    if (groupId !== null && list.some((p) => p.pgid === groupId)) deps.kill(-groupId, sig);
    for (const p of list) {
      if (p.pid !== process.pid && matches(p, run.runKey)) deps.kill(p.pid, sig);
    }
  };

  const found = targets(first);
  if (found.length === 0) return { ended: [], survivors: [], signal: null };

  signalAll(first, 'SIGTERM');
  let remaining = found;
  let waited = 0;
  let current: ProcInfo[] = first;
  while (waited < ORPHAN_GRACE_MS) {
    await deps.sleep(ORPHAN_POLL_MS);
    waited += ORPHAN_POLL_MS;
    current = await deps.list();
    remaining = targets(current);
    if (remaining.length === 0) {
      log.info('ended a leftover agent of an interrupted run', {
        task: run.task,
        run: run.run,
        pids: found,
        signal: 'SIGTERM',
      });
      return { ended: found, survivors: [], signal: 'SIGTERM' };
    }
  }

  signalAll(current, 'SIGKILL');
  await deps.sleep(ORPHAN_SETTLE_MS);
  const after = targets(await deps.list());
  if (after.length > 0) {
    log.error('a leftover agent did not end', { task: run.task, run: run.run, pids: after });
    return { ended: found.filter((p) => !after.includes(p)), survivors: after, signal: 'SIGKILL' };
  }
  log.info('ended a leftover agent of an interrupted run', {
    task: run.task,
    run: run.run,
    pids: found,
    signal: 'SIGKILL',
  });
  return { ended: found, survivors: [], signal: 'SIGKILL' };
}
