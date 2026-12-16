import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { isContainerEvidence, readProcTable } from '../src/bartleby/proc-table.js';

const HOST_NS = 'pid:[4026531836]';
const CONTAINER_NS = 'pid:[4026532555]';
const HOST_USER = 'user:[4026531837]';
const OWN_USER = 'user:[4026532777]';

interface FakeProc {
  pid: number;
  name: string;
  uid: number;
  ppid?: number;
  state?: string;
  ns?: string | null;
  userNs?: string | null;
  cgroup?: string;
}

function fakeProc(root: string, p: FakeProc): void {
  const dir = path.join(root, String(p.pid));
  fs.mkdirSync(path.join(dir, 'ns'), { recursive: true });
  const lines = [
    `Name:\t${p.name}`,
    `State:\t${p.state ?? 'S'} (sleeping)`,
    `PPid:\t${p.ppid ?? 1}`,
    `Uid:\t${p.uid}\t${p.uid}\t${p.uid}\t${p.uid}`,
  ];
  fs.writeFileSync(path.join(dir, 'status'), lines.join('\n') + '\n');
  if (p.ns !== undefined && p.ns !== null) fs.symlinkSync(p.ns, path.join(dir, 'ns', 'pid'));
  const user = p.userNs === undefined ? HOST_USER : p.userNs;
  if (user !== null) fs.symlinkSync(user, path.join(dir, 'ns', 'user'));
  if (p.cgroup !== undefined) fs.writeFileSync(path.join(dir, 'cgroup'), `0::${p.cgroup}\n`);
}

function fakeRoot(procs: FakeProc[], opts: { init?: boolean; self?: boolean } = {}): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-proc-'));
  if (opts.init !== false) fakeProc(root, { pid: 1, name: 'systemd', uid: 0, ppid: 0, ns: HOST_NS, userNs: HOST_USER });
  if (opts.self === true) {
    fs.mkdirSync(path.join(root, 'self', 'ns'), { recursive: true });
    fs.symlinkSync(HOST_NS, path.join(root, 'self', 'ns', 'pid'));
    fs.symlinkSync(HOST_USER, path.join(root, 'self', 'ns', 'user'));
  }
  for (const p of procs) fakeProc(root, p);
  return root;
}

describe('process table', () => {
  it('needs a container cgroup, or a foreign PID namespace in the host user namespace, and fails safe otherwise', () => {
    const base = { cgroup: null, pidNs: CONTAINER_NS, hostPidNs: HOST_NS, userNs: HOST_USER, hostUserNs: HOST_USER };
    assert.equal(isContainerEvidence(base), true);
    assert.equal(isContainerEvidence({ ...base, userNs: OWN_USER }), false);
    assert.equal(isContainerEvidence({ ...base, pidNs: HOST_NS }), false);
    assert.equal(isContainerEvidence({ ...base, pidNs: null }), false);
    assert.equal(isContainerEvidence({ ...base, userNs: null }), false);
    assert.equal(isContainerEvidence({ ...base, hostPidNs: null }), false);
    assert.equal(isContainerEvidence({ ...base, hostUserNs: null }), false);
    assert.equal(isContainerEvidence({ ...base, pidNs: null, cgroup: '/kubepods/burstable/pod1/abc' }), true);
  });

  it('marks a process whose PID namespace differs from init as a container process', () => {
    const root = fakeRoot([
      { pid: 200, name: 'bash', uid: 61001, ns: HOST_NS },
      { pid: 300, name: 'postgres', uid: 1001, ns: CONTAINER_NS },
    ]);
    const table = readProcTable(root);
    assert.equal(table.find((p) => p.pid === 200)?.container, false);
    const pg = table.find((p) => p.pid === 300);
    assert.equal(pg?.container, true);
    assert.equal(pg?.command, 'postgres');
    assert.equal(pg?.uid, 1001);
  });

  it('treats a process as a host process when its namespace cannot be read', () => {
    const root = fakeRoot([{ pid: 200, name: 'bash', uid: 61001, ns: null }]);
    assert.equal(readProcTable(root).find((p) => p.pid === 200)?.container, false);
  });

  it('treats everything as host when the host namespace cannot be read', () => {
    const root = fakeRoot([{ pid: 300, name: 'postgres', uid: 1001, ns: CONTAINER_NS }], { init: false });
    assert.equal(readProcTable(root).find((p) => p.pid === 300)?.container, false);
  });

  it('falls back to the reader own namespace when init is unreadable', () => {
    const root = fakeRoot([{ pid: 300, name: 'postgres', uid: 1001, ns: CONTAINER_NS }], { init: false, self: true });
    assert.equal(readProcTable(root).find((p) => p.pid === 300)?.container, true);
  });

  it('treats a process the worker put in its own PID and user namespace as a host process', () => {
    const root = fakeRoot([
      {
        pid: 400,
        name: 'sleep',
        uid: 61001,
        ns: CONTAINER_NS,
        userNs: OWN_USER,
        cgroup: '/user.slice/user-61001.slice/session-3.scope',
      },
    ]);
    assert.equal(readProcTable(root).find((p) => p.pid === 400)?.container, false);
  });

  it('marks kubepods and docker cgroup processes as containers even when their namespaces are unreadable', () => {
    const root = fakeRoot([
      { pid: 500, name: 'redis-server', uid: 1001, ns: null, userNs: null, cgroup: '/kubepods/besteffort/pod9/c1' },
      { pid: 501, name: 'postgres', uid: 1001, ns: null, userNs: null, cgroup: '/system.slice/docker-abc.scope' },
      { pid: 502, name: 'bash', uid: 61001, ns: null, userNs: null, cgroup: '/user.slice/x.scope' },
    ]);
    const table = readProcTable(root);
    assert.equal(table.find((p) => p.pid === 500)?.container, true);
    assert.equal(table.find((p) => p.pid === 501)?.container, true);
    assert.equal(table.find((p) => p.pid === 502)?.container, false);
  });

  it('skips zombies', () => {
    const root = fakeRoot([{ pid: 200, name: 'defunct', uid: 61001, state: 'Z', ns: HOST_NS }]);
    assert.equal(
      readProcTable(root).some((p) => p.pid === 200),
      false,
    );
  });
});
