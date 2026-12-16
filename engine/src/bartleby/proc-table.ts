import fs from 'node:fs';

export interface ProcInfo {
  pid: number;
  ppid: number;
  uid: number;
  container?: boolean;
  command?: string;
}

const CONTAINER_CGROUP = /kubepods|docker|containerd|libpod|crio/;

export function isContainerEvidence(o: {
  cgroup: string | null;
  pidNs: string | null;
  hostPidNs: string | null;
  userNs: string | null;
  hostUserNs: string | null;
}): boolean {
  if (o.cgroup !== null && CONTAINER_CGROUP.test(o.cgroup)) return true;
  if (o.pidNs === null || o.hostPidNs === null || o.userNs === null || o.hostUserNs === null) return false;
  return o.pidNs !== o.hostPidNs && o.userNs === o.hostUserNs;
}

function readlinkOrNull(p: string): string | null {
  try {
    return fs.readlinkSync(p);
  } catch {
    return null;
  }
}

function readFileOrNull(p: string): string | null {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return null;
  }
}

function readProc(
  procRoot: string,
  pid: number,
  host: { pidNs: string | null; userNs: string | null },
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
  if (!uid || !ppid) return null;
  const container = isContainerEvidence({
    cgroup: readFileOrNull(`${procRoot}/${pid}/cgroup`),
    pidNs: readlinkOrNull(`${procRoot}/${pid}/ns/pid`),
    hostPidNs: host.pidNs,
    userNs: readlinkOrNull(`${procRoot}/${pid}/ns/user`),
    hostUserNs: host.userNs,
  });
  return {
    uid: Number(uid[1]),
    ppid: Number(ppid[1]),
    state: state?.[1] ?? '',
    container,
    command: name?.[1]?.trim() ?? '',
  };
}

export function readProcTable(procRoot = '/proc'): ProcInfo[] {
  const host = {
    pidNs: readlinkOrNull(`${procRoot}/1/ns/pid`) ?? readlinkOrNull(`${procRoot}/self/ns/pid`),
    userNs: readlinkOrNull(`${procRoot}/1/ns/user`) ?? readlinkOrNull(`${procRoot}/self/ns/user`),
  };
  const list: ProcInfo[] = [];
  for (const name of fs.readdirSync(procRoot)) {
    if (!/^\d+$/.test(name)) continue;
    const info = readProc(procRoot, Number(name), host);
    if (info === null || info.state === 'Z' || info.state === 'X') continue;
    list.push({ pid: Number(name), ppid: info.ppid, uid: info.uid, container: info.container, command: info.command });
  }
  return list;
}
