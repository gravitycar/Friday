import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, mock } from 'node:test';
import { CommandFailedError, runCommand, runCommandOk, startProcess } from '../src/exec.js';

const node = process.execPath;
const js = (script: string, extra: string[] = []): string[] => ['-e', script, ...extra];
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('exec', () => {
  it('captures output and exit code', async () => {
    const r = await runCommand(node, js('process.stdout.write("o");process.stderr.write("e");process.exit(3)'));
    assert.equal(r.code, 3);
    assert.equal(r.stdout, 'o');
    assert.equal(r.stderr, 'e');
  });

  it('never runs arguments through a shell', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-exec-'));
    const arg = `$(touch ${tmp}/pwned); echo hi`;
    const r = await runCommand(node, js('console.log(process.argv[1])', [arg]));
    assert.equal(r.stdout.trim(), arg);
    assert.ok(!fs.existsSync(path.join(tmp, 'pwned')));
  });

  it('passes an empty argument through', async () => {
    const r = await runCommand(node, js('console.log(JSON.stringify(process.argv.slice(1)))', ['']));
    assert.equal(r.stdout.trim(), '[""]');
  });

  it('ignores stdin when no input is given', async () => {
    const r = await runCommand(
      node,
      js('let n=0;process.stdin.on("data",d=>n+=d.length).on("end",()=>console.log(n))'),
    );
    assert.equal(r.stdout.trim(), '0');
  });

  it('writes input to stdin', async () => {
    const r = await runCommand(node, js('process.stdin.pipe(process.stdout)'), { input: 'hello' });
    assert.equal(r.stdout, 'hello');
  });

  it('reports a missing program without rejecting', async () => {
    const r = await runCommand('friday-no-such-program', []);
    assert.equal(r.code, 127);
    assert.ok(r.spawnError);
  });

  it('kills the whole group on timeout', async () => {
    const script = `
      const { spawn } = require('node:child_process');
      const g = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], { stdio: 'ignore' });
      console.log(g.pid);
      setTimeout(()=>{},60000);
    `;
    const r = await runCommand(node, js(script), { timeoutMs: 500, killGraceMs: 200 });
    assert.equal(r.timedOut, true);
    const pid = Number(r.stdout.trim());
    await sleep(100);
    assert.throws(
      () => process.kill(pid, 0),
      (e: NodeJS.ErrnoException) => e.code === 'ESRCH',
    );
  });

  it('stops on abort', async () => {
    const ac = new AbortController();
    const p = runCommand(node, js('setTimeout(()=>{},60000)'), { signal: ac.signal });
    setTimeout(() => ac.abort(), 100);
    const r = await p;
    assert.equal(r.aborted, true);
    assert.equal(r.code, 143);
  });

  it('does not start when already aborted', async () => {
    const ac = new AbortController();
    ac.abort();
    const proc = startProcess(node, js('1'), { signal: ac.signal });
    assert.equal(proc.pid, undefined);
    const r = await proc.result;
    assert.equal(r.aborted, true);
  });

  it('escalates to SIGKILL when SIGTERM is ignored', async () => {
    const proc = startProcess(node, js('process.on("SIGTERM",()=>{});console.log("up");setTimeout(()=>{},60000)'), {
      killGraceMs: 200,
      onStdoutLine: () => proc.stop(),
    });
    const r = await proc.result;
    assert.equal(r.signal, 'SIGKILL');
    assert.equal(r.code, 137);
  });

  it('delivers whole lines across chunks', async () => {
    const lines: string[] = [];
    const script = 'process.stdout.write("a\\nb");setTimeout(()=>process.stdout.write("c\\n"),50)';
    const r = await runCommand(node, js(script), { onStdoutLine: (l) => lines.push(l) });
    assert.deepEqual(lines, ['a', 'bc']);
    assert.equal(r.stdout, '');
  });

  it('stops a process that exceeds the output cap', async () => {
    const r = await runCommand(node, js('process.stdout.write("x".repeat(2*1024*1024));setTimeout(()=>{},60000)'), {
      maxOutputBytes: 1024,
      killGraceMs: 200,
    });
    assert.equal(r.overflowed, true);
  });

  it('leaves the event loop free while a child runs', async () => {
    const p = runCommand(node, js('setTimeout(()=>{},300)'));
    let fired = false;
    setTimeout(() => (fired = true), 20);
    await p.then(() => assert.equal(fired, true));
  });

  it('runCommandOk throws with command and stderr on failure', async () => {
    await assert.rejects(
      runCommandOk(node, js('console.error("bad");process.exit(2)')),
      (e: unknown) =>
        e instanceof CommandFailedError && e.message.includes('bad') && e.message.includes(node) && e.result.code === 2,
    );
  });

  it('runCommandOk throws when the command times out', async () => {
    await assert.rejects(
      runCommandOk(node, js('setTimeout(()=>{},60000)'), { timeoutMs: 200, killGraceMs: 100 }),
      (e: unknown) => e instanceof CommandFailedError && e.result.timedOut,
    );
  });

  it('reports 128 plus the signal number for any fatal signal', async () => {
    const r = await runCommand(node, js('process.kill(process.pid, "SIGQUIT");setTimeout(()=>{},60000)'));
    assert.equal(r.signal, 'SIGQUIT');
    assert.equal(r.code, 131);
  });

  it('runCommandOk returns stdout on success', async () => {
    assert.equal(await runCommandOk(node, js('console.log("ok")')), 'ok\n');
  });

  it('stops a child that has already exited without throwing', async () => {
    const proc = startProcess('/bin/sh', ['-c', 'exit 0']);
    await proc.result;
    assert.doesNotThrow(() => {
      proc.stop();
    });
  });

  it('does not signal anything when stopped after the child was reaped', async () => {
    const proc = startProcess('/bin/sh', ['-c', 'exit 0'], { killGraceMs: 10 });
    await proc.result;
    const kill = mock.method(process, 'kill', () => true);
    try {
      proc.stop();
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(kill.mock.callCount(), 0);
    } finally {
      kill.mock.restore();
    }
  });

  it('stops from the stdout handler of a child that exits straight after writing', async () => {
    for (let i = 0; i < 25; i++) {
      const proc = startProcess('/bin/sh', ['-c', 'echo up'], {
        onStdoutLine: () => {
          proc.stop();
        },
      });
      await assert.doesNotReject(proc.result);
    }
  });
});
