import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { BartlebyResumeOpenError, BartlebyRunnerError, BartlebyUnreachableError } from '../src/bartleby/errors.js';
import { BartlebyRemote, RUNNER_COMMAND, SSH_OPTS, STAGE_COMMAND } from '../src/bartleby/remote.js';
import { createLogger } from '../src/log.js';

const HOST = 'bartleby.local';
const KEY = 'tk_abc-20261215120000-abcd';

interface Fake {
  bin: string;
  calls(): string[][];
  batch(): string;
}

function fakeTool(
  dir: string,
  name: string,
  o: { stdout?: string | Buffer; stderr?: string; exit?: number } = {},
): Fake {
  const log = path.join(dir, `${name}.log`);
  const out = path.join(dir, `${name}.out`);
  const batch = path.join(dir, `${name}.batch`);
  fs.writeFileSync(out, o.stdout ?? '');
  fs.writeFileSync(path.join(dir, `${name}.err`), o.stderr ?? '');
  const bin = path.join(dir, name);
  fs.writeFileSync(
    bin,
    [
      '#!/bin/sh',
      `{ for a in "$@"; do printf '%s\\n' "$a"; done; echo '---'; } >> '${log}'`,
      `printf '%s\\n' "$FRIDAY_RUN" >> '${path.join(dir, `${name}.env`)}'`,
      `if [ "$1" = "-b" ]; then cp "$2" '${batch}'; fi`,
      `cat '${out}'`,
      `cat '${path.join(dir, `${name}.err`)}' >&2`,
      `exit ${o.exit ?? 0}`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  return {
    bin,
    calls: () =>
      fs.existsSync(log)
        ? fs
            .readFileSync(log, 'utf8')
            .split('---\n')
            .filter((c) => c !== '')
            .map((c) => c.split('\n').slice(0, -1))
        : [],
    batch: () => fs.readFileSync(batch, 'utf8'),
  };
}

function rig(o: { stdout?: string | Buffer; stderr?: string; exit?: number } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-remote-')));
  const ssh = fakeTool(dir, 'ssh', o);
  const sftp = fakeTool(dir, 'sftp', o);
  const remote = new BartlebyRemote({
    host: () => HOST,
    log: createLogger({ name: 'test', sink: () => undefined }),
    sshBin: ssh.bin,
    sftpBin: sftp.bin,
  });
  return { dir, ssh, sftp, remote };
}

const WORKER = ['sudo', '-n', '-u', 'quickwin', '-H', RUNNER_COMMAND];

describe('BartlebyRemote command lines', () => {
  it('runs worker steps through sudo as quickwin with no login shell', async () => {
    const r = rig({ stdout: '{"head":"abc"}' });
    assert.deepEqual(await r.remote.prepare(KEY), { head: 'abc' });
    assert.deepEqual(r.ssh.calls(), [[...SSH_OPTS, HOST, ...WORKER, 'prepare', KEY]]);
    const call = r.ssh.calls()[0] as string[];
    assert.ok(call.includes('-n'));
    assert.ok(!call.some((w) => /bash|^-l$|-c/.test(w)));
    assert.equal(RUNNER_COMMAND, '/srv/quickwin/bin/friday-runner');
  });

  it('runs owner steps through the stage command with no sudo', async () => {
    const r = rig({ stdout: '{"protocol":1,"node":true}' });
    assert.deepEqual(await r.remote.ping(), { protocol: 1, node: true });
    assert.deepEqual(r.ssh.calls(), [[...SSH_OPTS, HOST, STAGE_COMMAND, 'ping']]);
    assert.equal(STAGE_COMMAND, '/srv/quickwin/bin/friday-stage');
  });

  it('uses the batch, connect timeout and no remote command for the ssh options', () => {
    assert.deepEqual(SSH_OPTS.slice(0, 5), ['-n', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10']);
  });

  const unsafe = ['a b', 'x;rm', '$(id)', 'a`b`', 'a\nb', 'a"b', "a'b", '', 'a|b', 'a&b', 'a>b', 'a*b', '../a b'];
  for (const word of unsafe) {
    it(`refuses the unsafe run key ${JSON.stringify(word)} before spawning`, async () => {
      const r = rig();
      await assert.rejects(r.remote.prepare(word), BartlebyRunnerError);
      await assert.rejects(r.remote.seal(word), BartlebyRunnerError);
      await assert.rejects(r.remote.removeRunFiles(word), BartlebyRunnerError);
      await assert.rejects(r.remote.removeClone(word), BartlebyRunnerError);
      await assert.rejects(async () => r.remote.readFile(word, 'outbox', path.join(r.dir, 'x')), BartlebyRunnerError);
      await assert.rejects(r.remote.upload(path.join(r.dir, 'stage'), word), BartlebyRunnerError);
      assert.deepEqual(r.ssh.calls(), []);
      assert.deepEqual(r.sftp.calls(), []);
    });
  }
});

describe('BartlebyRemote worker call ordering', () => {
  it('runs worker calls one at a time', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-remote-')));
    const log = path.join(dir, 'order.log');
    const bin = path.join(dir, 'ssh');
    fs.writeFileSync(
      bin,
      [
        '#!/bin/sh',
        `echo start >> '${log}'`,
        'sleep 0.2',
        `echo end >> '${log}'`,
        'case "$*" in *sessions*) echo \'{"resume":[]}\';; *prepare*) echo \'{"head":null}\';; esac',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    const remote = new BartlebyRemote({
      host: () => HOST,
      log: createLogger({ name: 'test', sink: () => undefined }),
      sshBin: bin,
    });
    await Promise.all([remote.prepare(KEY), remote.resumeSessions(), remote.resumeSessions()]);
    assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), ['start', 'end', 'start', 'end', 'start', 'end']);
  });
});

describe('BartlebyRemote stop behind a long prepare', () => {
  it('lets stopAll run once an abort cancels the slow prepare', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-remote-')));
    const bin = path.join(dir, 'ssh');
    fs.writeFileSync(bin, ['#!/bin/sh', 'case "$*" in *prepare*) exec sleep 30;; esac', ''].join('\n'), {
      mode: 0o755,
    });
    const remote = new BartlebyRemote({
      host: () => HOST,
      log: createLogger({ name: 'test', sink: () => undefined }),
      sshBin: bin,
    });
    const ctrl = new AbortController();
    const prepared = remote.prepare(KEY, ctrl.signal).catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 200));
    const stopped = remote.stopAll();
    const started = Date.now();
    ctrl.abort('stop');
    await prepared;
    await stopped;
    assert.ok(Date.now() - started < 5000);
  });
});

describe('BartlebyRemote errors', () => {
  it('reports exit 255 as Bartleby not answering', async () => {
    const r = rig({ exit: 255, stderr: 'ssh: connect to host failed' });
    const err = await r.remote.ping().catch((e: unknown) => e);
    assert.ok(err instanceof BartlebyUnreachableError);
    assert.equal(err.transient, true);
  });

  it('reports a missing ssh program as Bartleby not answering', async () => {
    const r = rig();
    const remote = new BartlebyRemote({
      host: () => HOST,
      log: createLogger({ name: 'test', sink: () => undefined }),
      sshBin: path.join(r.dir, 'no-such-ssh'),
    });
    await assert.rejects(remote.ping(), BartlebyUnreachableError);
  });

  it('reports runner exit 76 as a transient Resume wait', async () => {
    const r = rig({ exit: 76 });
    const err = await r.remote.prepare(KEY).catch((e: unknown) => e);
    assert.ok(err instanceof BartlebyResumeOpenError);
    assert.equal(err.transient, true);
    assert.ok(err.message.includes('Resume session'));
    await assert.rejects(r.remote.finish(KEY), BartlebyResumeOpenError);
  });

  const codes: [number, boolean][] = [
    [73, true],
    [74, false],
    [65, false],
    [75, false],
    [77, false],
    [1, false],
  ];
  for (const [code, transient] of codes) {
    it(`reports runner exit ${code} as ${transient ? 'transient' : 'not transient'}`, async () => {
      const r = rig({ exit: code, stderr: 'friday-runner: why' });
      const err = await r.remote.prepare(KEY).catch((e: unknown) => e);
      assert.ok(err instanceof BartlebyRunnerError);
      assert.equal(err.transient, transient);
      assert.equal(err.code, code);
      assert.equal(err.step, 'prepare');
      assert.ok(err.message.includes('friday-runner: why'));
    });
  }

  it('refuses a runner whose protocol is out of date', async () => {
    const r = rig({ stdout: '{"protocol":0,"node":true}' });
    const err = await r.remote.ping().catch((e: unknown) => e);
    assert.ok(err instanceof BartlebyRunnerError);
    assert.match(err.message, /out of date.*provision\.sh/);
  });

  const garbage: [string, (r: ReturnType<typeof rig>) => Promise<unknown>][] = [
    ['ping', (r) => r.remote.ping()],
    ['seal', (r) => r.remote.seal(KEY)],
    ['prepare', (r) => r.remote.prepare(KEY)],
    ['sessions', (r) => r.remote.resumeSessions()],
    ['finish', (r) => r.remote.finish(KEY)],
    ['list-clones', (r) => r.remote.listClones()],
  ];
  for (const [step, call] of garbage) {
    for (const stdout of ['not json', '{"unexpected":1}', '[]']) {
      it(`rejects ${step} output ${JSON.stringify(stdout)}`, async () => {
        const r = rig({ stdout });
        await assert.rejects(call(r), BartlebyRunnerError);
      });
    }
  }
});

describe('BartlebyRemote steps', () => {
  it('parses seal, sessions, finish and list-clones answers', async () => {
    const files = { 'job/job.md': 'a'.repeat(64) };
    assert.deepEqual(await rig({ stdout: JSON.stringify({ files, node: true }) }).remote.seal(KEY), {
      files,
      node: true,
    });
    assert.deepEqual(await rig({ stdout: '{"resume":["tk_a","tk_b"]}' }).remote.resumeSessions(), ['tk_a', 'tk_b']);
    const handback = { outbox: { kind: 'file', size: 3 }, bundle: null };
    assert.deepEqual(await rig({ stdout: JSON.stringify(handback) }).remote.finish(KEY), handback);
    assert.deepEqual(await rig({ stdout: '{"clones":["tk_a"]}' }).remote.listClones(), ['tk_a']);
  });

  it('sends each step to the right role and subcommand', async () => {
    const r = rig({ stdout: '{"resume":[],"clones":[],"files":{},"node":true,"outbox":null,"bundle":null}' });
    await r.remote.stopAll();
    await r.remote.resumeSessions();
    await r.remote.finish(KEY);
    await r.remote.listClones();
    await r.remote.removeClone('tk_abc');
    await r.remote.removeRunFiles(KEY);
    await r.remote.sweepRunFiles();
    await r.remote.seal(KEY);
    const tails = r.ssh.calls().map((c) => c.slice(SSH_OPTS.length + 1));
    assert.deepEqual(tails, [
      [...WORKER, 'stop'],
      [...WORKER, 'sessions'],
      [...WORKER, 'finish', KEY],
      [...WORKER, 'list-clones'],
      [...WORKER, 'remove-clone', 'tk_abc'],
      [STAGE_COMMAND, 'remove', KEY],
      [STAGE_COMMAND, 'sweep'],
      [STAGE_COMMAND, 'seal', KEY],
    ]);
  });

  it('streams the run output line by line through a worker run call', async () => {
    const r = rig({ stdout: 'one\ntwo\n', stderr: 'warn\n' });
    const out: string[] = [];
    const err: string[] = [];
    const proc = r.remote.startRun(KEY, {
      timeoutMs: 10_000,
      onStdoutLine: (l) => out.push(l),
      onStderrLine: (l) => err.push(l),
    });
    const res = await proc.result;
    assert.equal(res.code, 0);
    assert.deepEqual(out, ['one', 'two']);
    assert.deepEqual(err, ['warn']);
    assert.deepEqual(r.ssh.calls(), [[...SSH_OPTS, HOST, ...WORKER, 'run', KEY]]);
  });

  it('tags the local ssh of a run with the run key', async () => {
    const r = rig();
    const proc = r.remote.startRun(KEY, {
      timeoutMs: 10_000,
      onStdoutLine: () => undefined,
      onStderrLine: () => undefined,
    });
    await proc.result;
    assert.equal(fs.readFileSync(path.join(r.dir, 'ssh.env'), 'utf8'), `${KEY}\n`);
  });
});

describe('BartlebyRemote upload', () => {
  it('sends exactly the run files with an sftp batch and no remote command', async () => {
    const r = rig();
    const stage = path.join(r.dir, 'run', 'stage');
    fs.mkdirSync(stage, { recursive: true });
    await r.remote.upload(stage, KEY);
    assert.deepEqual(r.sftp.calls(), [
      ['-b', path.join(r.dir, 'run', 'upload.batch'), '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', HOST],
    ]);
    assert.equal(
      r.sftp.batch(),
      [
        `mkdir /srv/quickwin/runs/${KEY}`,
        `cd /srv/quickwin/runs/${KEY}`,
        `lcd "${stage}"`,
        'put -r job',
        'put -r settings',
        'put prompt.md',
        'put run.json',
        '',
      ].join('\n'),
    );
    assert.deepEqual(r.ssh.calls(), []);
  });

  it('quotes a stage path that holds a quote or a backslash', async () => {
    const r = rig();
    const stage = path.join(r.dir, 'we"ird\\run', 'stage');
    fs.mkdirSync(stage, { recursive: true });
    await r.remote.upload(stage, KEY);
    assert.ok(r.sftp.batch().includes(`lcd "${path.join(r.dir, 'we\\"ird\\\\run', 'stage')}"`));
  });

  it('reports a failed sftp as Bartleby not answering or a runner failure', async () => {
    const down = rig({ exit: 255 });
    const stage = path.join(down.dir, 'run', 'stage');
    fs.mkdirSync(stage, { recursive: true });
    await assert.rejects(down.remote.upload(stage, KEY), BartlebyUnreachableError);
    const failed = rig({ exit: 1, stderr: 'Permission denied' });
    const stage2 = path.join(failed.dir, 'run', 'stage');
    fs.mkdirSync(stage2, { recursive: true });
    await assert.rejects(failed.remote.upload(stage2, KEY), BartlebyRunnerError);
  });
});

describe('BartlebyRemote readFile', () => {
  it('writes the exact bytes of a binary file to the destination', async () => {
    const bytes = Buffer.from([0, 255, 1, 10, 13, 0, 128, 200, 0]);
    const r = rig({ stdout: bytes });
    const dest = path.join(r.dir, 'bundle');
    await r.remote.readFile('tk_abc', 'bundle', dest);
    assert.deepEqual(fs.readFileSync(dest), bytes);
    assert.deepEqual(r.ssh.calls(), [[...SSH_OPTS, HOST, ...WORKER, 'read', 'tk_abc', 'bundle']]);
    assert.equal(fs.statSync(dest).mode & 0o777, 0o600);
  });

  it('accepts an outbox of exactly one MiB and refuses one byte more', async () => {
    const ok = rig({ stdout: Buffer.alloc(1 << 20, 97) });
    await ok.remote.readFile('tk_abc', 'outbox', path.join(ok.dir, 'outbox'));
    assert.equal(fs.statSync(path.join(ok.dir, 'outbox')).size, 1 << 20);
    const big = rig({ stdout: Buffer.alloc((1 << 20) + 1, 97) });
    await assert.rejects(big.remote.readFile('tk_abc', 'outbox', path.join(big.dir, 'outbox')), /larger than/);
  });

  it('maps ssh and runner exit codes the same way as the other steps', async () => {
    const dest = (r: ReturnType<typeof rig>): string => path.join(r.dir, 'out');
    const down = rig({ exit: 255 });
    await assert.rejects(down.remote.readFile('tk_abc', 'outbox', dest(down)), BartlebyUnreachableError);
    const resume = rig({ exit: 76 });
    await assert.rejects(resume.remote.readFile('tk_abc', 'outbox', dest(resume)), BartlebyResumeOpenError);
    const missing = rig({ exit: 78, stderr: 'no such file' });
    const err = await missing.remote.readFile('tk_abc', 'outbox', dest(missing)).catch((e: unknown) => e);
    assert.ok(err instanceof BartlebyRunnerError);
    assert.equal(err.code, 78);
  });
});
