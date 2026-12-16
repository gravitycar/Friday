import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { isContainerNs, readProcTable } from '../src/bartleby/proc-table.js';

const HOST_NS = 'pid:[4026531836]';
const CONTAINER_NS = 'pid:[4026532555]';

interface FakeProc {
  pid: number;
  name: string;
  uid: number;
  ppid?: number;
  state?: string;
  ns?: string | null;
  nspid?: string;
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
  if (p.nspid !== undefined) lines.push(`NSpid:\t${p.nspid}`);
  fs.writeFileSync(path.join(dir, 'status'), lines.join('\n') + '\n');
  if (p.ns !== undefined && p.ns !== null) fs.symlinkSync(p.ns, path.join(dir, 'ns', 'pid'));
}

function fakeRoot(procs: FakeProc[], opts: { init?: boolean; self?: boolean } = {}): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-proc-'));
  if (opts.init !== false) fakeProc(root, { pid: 1, name: 'systemd', uid: 0, ppid: 0, ns: HOST_NS });
  if (opts.self === true) {
    fs.mkdirSync(path.join(root, 'self', 'ns'), { recursive: true });
    fs.symlinkSync(HOST_NS, path.join(root, 'self', 'ns', 'pid'));
  }
  for (const p of procs) fakeProc(root, p);
  return root;
}

describe('process table', () => {
  it('compares two PID namespaces and fails safe when either is unknown', () => {
    assert.equal(isContainerNs(CONTAINER_NS, HOST_NS), true);
    assert.equal(isContainerNs(HOST_NS, HOST_NS), false);
    assert.equal(isContainerNs(null, HOST_NS), false);
    assert.equal(isContainerNs(CONTAINER_NS, null), false);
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

  it('uses a nested NSpid entry when the namespace link is unreadable, and never otherwise', () => {
    const root = fakeRoot([
      { pid: 300, name: 'redis-server', uid: 1001, ns: null, nspid: '300\t1' },
      { pid: 301, name: 'bash', uid: 61001, ns: null, nspid: '301' },
    ]);
    const table = readProcTable(root);
    assert.equal(table.find((p) => p.pid === 300)?.container, true);
    assert.equal(table.find((p) => p.pid === 301)?.container, false);
  });

  it('skips zombies', () => {
    const root = fakeRoot([{ pid: 200, name: 'defunct', uid: 61001, state: 'Z', ns: HOST_NS }]);
    assert.equal(
      readProcTable(root).some((p) => p.pid === 200),
      false,
    );
  });
});
