import fs from 'node:fs';

export interface ProcInfo {
  pid: number;
  ppid: number;
  uid: number;
  container?: boolean;
  command?: string;
}

export function isContainerNs(ns: string | null, hostNs: string | null): boolean {
  return ns !== null && hostNs !== null && ns !== hostNs;
}

function readlinkOrNull(p: string): string | null {
  try {
    return fs.readlinkSync(p);
  } catch {
    return null;
  }
}

function readProc(
  procRoot: string,
  pid: number,
  hostNs: string | null,
): { uid: number; ppid: number; state: string; container: boolean; command: string } | null {
  let text: string;
  try {
    text = fs.readFileSync(`${procRoot}/${pid}/status`, 'utf8');
  } catch {
    return null;
  }
  const uid = /^Uid:\s+(\d+)/m.exec(text);
  const ppid = /^PPid:\s+(\d+)/m.exec(text);
  const state = /^State:\s+(\S)/m.exec(text);
  const name = /^Name:\s+(.*)$/m.exec(text);
  const nspid = /^NSpid:\s+(.*)$/m.exec(text);
  if (!uid || !ppid) return null;
  const ns = readlinkOrNull(`${procRoot}/${pid}/ns/pid`);
  const container = ns !== null ? isContainerNs(ns, hostNs) : (nspid?.[1]?.trim().split(/\s+/).length ?? 1) > 1;
  return {
    uid: Number(uid[1]),
    ppid: Number(ppid[1]),
    state: state?.[1] ?? '',
    container,
    command: name?.[1]?.trim() ?? '',
  };
}

export function readProcTable(procRoot = '/proc'): ProcInfo[] {
  const hostNs = readlinkOrNull(`${procRoot}/1/ns/pid`) ?? readlinkOrNull(`${procRoot}/self/ns/pid`);
  const list: ProcInfo[] = [];
  for (const name of fs.readdirSync(procRoot)) {
    if (!/^\d+$/.test(name)) continue;
    const info = readProc(procRoot, Number(name), hostNs);
    if (info === null || info.state === 'Z' || info.state === 'X') continue;
    list.push({ pid: Number(name), ppid: info.ppid, uid: info.uid, container: info.container, command: info.command });
  }
  return list;
}
