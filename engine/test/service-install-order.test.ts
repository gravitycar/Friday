import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { runCommand } from '../src/exec.js';
import { dbPath, ensureDir, installRecordPath } from '../src/paths.js';
import {
  installService,
  InstallPreflightError,
  PocAuditError,
  CommandNameTakenError,
  uninstallService,
} from '../src/service/install.js';
import { McpRegistrationError, unregisterMcp } from '../src/service/mcp-registration.js';
import { plistPath } from '../src/service/launchd.js';
import { readInstallRecord } from '../src/service/record.js';
import { makeFakePoc } from './support/fake-poc.js';
import { FakeSystem } from './support/fake-system.js';
import { restoreRoot, tempRoot } from './support/temp-root.js';

function setup(opts: { plist?: string } = {}) {
  tempRoot();
  const sys = new FakeSystem();
  const poc = makeFakePoc(sys.home, opts);
  return { sys, poc, command: path.join(sys.home, '.local', 'bin', 'friday') };
}

function key(c: { cmd: string; args: string[] }): string {
  if (c.cmd === 'plutil') return `plutil ${c.args[0]}`;
  if (c.cmd === '/bin/launchctl') return `launchctl ${c.args[0]}`;
  if (c.cmd.endsWith('claude')) return `claude ${c.args[0]} ${c.args[1]}`;
  return `${c.cmd} ${c.args[0]}`;
}

describe('install order and refusals', () => {
  afterEach(restoreRoot);

  it('audits first, then lints, reloads, repoints and registers, replacing the link after the repoint', async () => {
    const { sys, command } = setup({ plist: 'friday' });
    const linkAtCall: Record<string, boolean> = {};
    const base = sys.deps();
    const d = {
      ...base,
      run: (cmd: string, args: readonly string[]) => {
        const k = key({ cmd, args: [...args] });
        if (k === 'plutil -replace' || k === 'claude mcp add') linkAtCall[k] = fs.lstatSync(command).isSymbolicLink();
        return base.run(cmd, args);
      },
    };
    await installService(d);
    const seq = sys.calls.map(key);
    const at = (k: string) => seq.indexOf(k);
    assert.ok(at('plutil -convert') >= 0 && at('plutil -convert') < at('plutil -lint'));
    assert.ok(at('plutil -lint') < at('launchctl bootout'));
    assert.ok(at('launchctl bootout') < at('launchctl bootstrap'));
    assert.ok(at('launchctl bootstrap') < at('plutil -replace'));
    assert.ok(at('plutil -replace') < at('claude mcp remove'));
    assert.ok(at('claude mcp remove') < at('claude mcp add'));
    assert.equal(linkAtCall['plutil -replace'], true);
    assert.equal(linkAtCall['claude mcp add'], false);
  });

  it('writes nothing when the audit blocks', async () => {
    const { sys, command } = setup({ plist: '/usr/bin/other' });
    await assert.rejects(installService(sys.deps()), PocAuditError);
    assert.ok(fs.lstatSync(command).isSymbolicLink());
    assert.ok(!fs.existsSync(plistPath(sys.home)));
    assert.ok(!fs.existsSync(installRecordPath()));
    assert.equal(sys.calls.filter((c) => c.cmd === '/bin/launchctl').length, 0);
  });

  it('blocks on a foreign SwiftBar plugin and on a runner without the PATH prefix', async () => {
    const a = setup();
    const dir = path.join(a.sys.home, 'sb');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'x.sh'), 'friday\n');
    a.sys.swiftbarDir = dir;
    await assert.rejects(installService(a.sys.deps()), PocAuditError);
    const b = setup();
    fs.writeFileSync(path.join(b.poc.pocDir, 'dist/src/runner.js'), 'nothing\n');
    await assert.rejects(installService(b.sys.deps()), PocAuditError);
    assert.ok(fs.lstatSync(b.command).isSymbolicLink());
  });

  it('names the failed check and writes nothing on each preflight failure', async () => {
    const { sys, command } = setup();
    const empty = path.join(tempRoot(), 'checkout');
    fs.mkdirSync(empty);
    const rows: [string, Parameters<FakeSystem['deps']>[0], RegExp][] = [
      ['root', { uid: 0 }, /root/],
      ['old node', { nodeVersion: '20.1.0' }, /Node 20\.1\.0/],
      ['patch below the pin', { nodeVersion: '22.23.1' }, /Node 22\.23\.1/],
      ['next major', { nodeVersion: '23.0.0' }, /Node 23\.0\.0/],
      ['shim node', { nodePath: '/home/x/.asdf/shims/node' }, /not a fixed binary/],
      ['relative node', { nodePath: 'node' }, /not a fixed binary/],
      ['no build', { repoRoot: empty }, /main\.js is missing/],
      ['no claude', { claudeBin: null }, /Claude Code was not found on PATH/],
      ['quote in home', { home: "/a'b" }, /quote or a newline/],
    ];
    for (const [name, over, re] of rows) {
      await assert.rejects(
        installService(sys.deps(over)),
        (e: Error) => e instanceof InstallPreflightError && re.test(e.message),
        name,
      );
    }
    assert.ok(fs.lstatSync(command).isSymbolicLink());
    assert.equal(sys.calls.length, 0);
    assert.ok(!fs.existsSync(plistPath(sys.home)));
  });

  it('refuses a symlink to something other than the POC and a directory', async () => {
    const { sys, command } = setup();
    fs.rmSync(command);
    fs.symlinkSync('/bin/ls', command);
    await assert.rejects(installService(sys.deps()), CommandNameTakenError);
    fs.rmSync(command);
    fs.mkdirSync(command);
    await assert.rejects(installService(sys.deps()), CommandNameTakenError);
    assert.ok(!fs.existsSync(plistPath(sys.home)));
  });

  it('waits the full 20 s for a silent engine and ends with no status', async () => {
    const { sys } = setup();
    sys.engineAnswers = false;
    let slept = 0;
    const result = await installService(
      sys.deps({
        sleep: (ms) => {
          slept += ms;
          return Promise.resolve();
        },
      }),
    );
    assert.equal(result.status, null);
    assert.equal(slept, 20_000);
    assert.ok(fs.existsSync(plistPath(sys.home)));
    assert.ok(readInstallRecord() !== null);
  });

  it('adds a retry hint to a launchctl failure and keeps the steps already done', async () => {
    const { sys } = setup();
    const base = sys.deps();
    const d = {
      ...base,
      run: (cmd: string, args: readonly string[]) =>
        cmd === '/bin/launchctl' && args[0] === 'bootstrap'
          ? Promise.resolve({
              code: 5,
              signal: null,
              stdout: '',
              stderr: 'nope',
              timedOut: false,
              aborted: false,
              overflowed: false,
            })
          : base.run(cmd, args),
    };
    await assert.rejects(installService(d), /exited 5: nope[\s\S]*Run friday install again after fixing this\./);
    assert.ok(fs.existsSync(plistPath(sys.home)));
  });

  it('only calls claude to remove and add the friday server, at user scope', async () => {
    const { sys } = setup();
    await installService(sys.deps());
    await uninstallService(sys.deps());
    const claude = sys.calls.filter((c) => c.cmd.endsWith('claude'));
    assert.ok(claude.length >= 3);
    for (const c of claude) {
      assert.ok(c.args[1] === 'remove' || c.args[1] === 'add');
      assert.equal(c.args[0], 'mcp');
      assert.deepEqual(c.args.slice(2, 5), ['--scope', 'user', 'friday']);
    }
  });

  it('keeps the store and a command file it did not write on uninstall', async () => {
    const { sys, command } = setup();
    ensureDir(path.dirname(dbPath()));
    fs.writeFileSync(dbPath(), 'rows');
    await installService(sys.deps());
    fs.rmSync(command);
    fs.writeFileSync(command, '#!/bin/sh\necho mine\n');
    await uninstallService(sys.deps());
    assert.equal(fs.readFileSync(command, 'utf8'), '#!/bin/sh\necho mine\n');
    assert.equal(fs.readFileSync(dbPath(), 'utf8'), 'rows');
    assert.ok(!fs.existsSync(plistPath(sys.home)));
    assert.equal(readInstallRecord(), null);
  });

  it('removes the command when there was no POC to restore', async () => {
    tempRoot();
    const sys = new FakeSystem();
    const command = path.join(sys.home, '.local/bin/friday');
    await installService(sys.deps());
    assert.ok(fs.existsSync(command));
    await uninstallService(sys.deps());
    assert.ok(!fs.existsSync(command));
  });

  it('uninstalls without a record and without claude, restoring the POC named in the launcher', async () => {
    const { sys, poc, command } = setup();
    await installService(sys.deps());
    fs.rmSync(installRecordPath());
    const lines: string[] = [];
    await uninstallService(sys.deps({ claudeBin: null, out: (l) => lines.push(l) }));
    assert.match(lines.join('\n'), /claude mcp remove --scope user friday/);
    assert.equal(fs.realpathSync(command), fs.realpathSync(poc.pocBin));
  });

  it('falls back to the recorded POC when the launcher names one that is gone', async () => {
    const { sys, command } = setup();
    await installService(sys.deps());
    const alt = path.join(sys.home, 'alt-poc');
    fs.writeFileSync(alt, '#!/bin/sh\n', { mode: 0o755 });
    const record = JSON.parse(fs.readFileSync(installRecordPath(), 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(installRecordPath(), JSON.stringify({ ...record, poc_bin: alt }));
    const text = fs.readFileSync(command, 'utf8').replace(/^POC='.*'$/m, "POC='/nowhere/friday'");
    fs.writeFileSync(command, text);
    await uninstallService(sys.deps());
    assert.equal(fs.realpathSync(command), fs.realpathSync(alt));
  });

  it('falls back to the default POC path when the launcher and the record name missing ones', async () => {
    const { sys, poc, command } = setup();
    await installService(sys.deps());
    fs.rmSync(installRecordPath());
    const text = fs.readFileSync(command, 'utf8').replace(/^POC='.*'$/m, "POC='/nowhere/friday'");
    fs.writeFileSync(command, text);
    await uninstallService(sys.deps());
    assert.equal(fs.realpathSync(command), fs.realpathSync(poc.pocBin));
  });

  it('removes the command when no POC path named anywhere exists', async () => {
    const { sys, poc, command } = setup();
    await installService(sys.deps());
    fs.rmSync(path.join(poc.pocDir, '..', '..'), { recursive: true });
    await uninstallService(sys.deps());
    assert.ok(!fs.existsSync(command));
  });

  it('never replaces a foreign symlink or a file that merely names a POC on uninstall', async () => {
    const { sys, poc, command } = setup();
    await installService(sys.deps());
    fs.rmSync(command);
    fs.writeFileSync(command, `#!/bin/sh\nPOC='${poc.pocBin}'\n`);
    await uninstallService(sys.deps());
    assert.equal(fs.readFileSync(command, 'utf8'), `#!/bin/sh\nPOC='${poc.pocBin}'\n`);
    fs.rmSync(command);
    fs.symlinkSync('/bin/ls', command);
    await installService(sys.deps()).catch(() => undefined);
    assert.equal(fs.readlinkSync(command), '/bin/ls');
    await uninstallService(sys.deps());
    assert.equal(fs.readlinkSync(command), '/bin/ls');
  });

  it('reinstalls over a launcher using the recorded POC only while it exists', async () => {
    const { sys, poc, command } = setup();
    await installService(sys.deps());
    fs.rmSync(path.join(poc.pocDir, '..', '..'), { recursive: true });
    const again = await installService(sys.deps());
    assert.equal(again.record.poc_bin, null);
    assert.ok(!fs.readFileSync(command, 'utf8').includes('POC='));
  });
});

describe('taking over the command name', () => {
  afterEach(restoreRoot);

  it('keeps POC plists and POC callers working while bare status reaches v1', async () => {
    const { sys, poc, command } = setup({ plist: 'friday' });
    const d = sys.deps();
    await installService(d);
    const plist = JSON.parse(
      (
        await runCommand('plutil', [
          '-convert',
          'json',
          '-o',
          '-',
          path.join(sys.home, 'Library/LaunchAgents/com.mike.friday.pipeline-watch.plist'),
        ])
      ).stdout,
    ) as { ProgramArguments: string[] };
    assert.equal(plist.ProgramArguments[0], poc.pocBin);
    const env = { PATH: process.env['PATH'], FRIDAY_ROOT: process.env['FRIDAY_ROOT'], HOME: sys.home };
    const act = await runCommand('/bin/sh', [command, 'act', 'retry-job'], { env });
    assert.equal(act.stdout.trim(), 'poc act retry-job');
    const agent = await runCommand('/bin/sh', [command, 'status'], {
      env: { ...env, FRIDAY_PROCESS: 'pipeline-watch' },
    });
    assert.equal(agent.stdout.trim(), 'poc status');
    const v1 = await runCommand('/bin/sh', [command, 'status'], { env });
    assert.equal(v1.code, 3);
    assert.match(v1.stderr, /Friday's engine is not running/);
  });

  it('restores the POC link on uninstall after a failed mcp add left no record', async () => {
    const { sys, poc, command } = setup();
    const base = sys.deps();
    const failing = sys.deps({
      run: (cmd, args, opts) =>
        cmd.endsWith('claude') && args[1] === 'add'
          ? Promise.resolve({
              code: 1,
              signal: null,
              stdout: '',
              stderr: 'boom',
              timedOut: false,
              aborted: false,
              overflowed: false,
            })
          : base.run(cmd, args, opts),
    });
    await assert.rejects(installService(failing), /claude mcp add failed/);
    assert.equal(readInstallRecord(), null);
    assert.ok(!fs.lstatSync(command).isSymbolicLink());
    await uninstallService(sys.deps());
    assert.equal(fs.realpathSync(command), fs.realpathSync(poc.pocBin));
  });

  it('leaves no service loaded when uninstall follows an install that failed after bootstrap', async () => {
    const { sys } = setup();
    const base = sys.deps();
    const failing = sys.deps({
      run: (cmd, args, opts) =>
        cmd.endsWith('claude') && args[1] === 'add'
          ? Promise.resolve({
              code: 1,
              signal: null,
              stdout: '',
              stderr: 'boom',
              timedOut: false,
              aborted: false,
              overflowed: false,
            })
          : base.run(cmd, args, opts),
    });
    await assert.rejects(installService(failing));
    assert.ok(sys.loaded.size > 0);
    await uninstallService(sys.deps());
    assert.equal(sys.loaded.size, 0);
    assert.ok(!fs.existsSync(plistPath(sys.home)));
  });

  describe('mcp remove when friday is not registered', () => {
    const reply = (stdout: string, stderr: string) => ({
      code: 1,
      signal: null,
      stdout,
      stderr,
      timedOut: false,
      aborted: false,
      overflowed: false,
    });
    const real = 'No MCP server named "friday" in user scope';

    for (const [where, stdout, stderr] of [
      ['stderr', '', real],
      ['stdout', real, ''],
      ['stderr in other case', '', real.toUpperCase()],
    ] as const) {
      it(`treats the real not-registered reply on ${where} as success`, async () => {
        const { sys } = setup();
        const base = sys.deps();
        const d = sys.deps({
          run: (cmd, args, opts) =>
            cmd.endsWith('claude') && args[1] === 'remove'
              ? Promise.resolve(reply(stdout, stderr))
              : base.run(cmd, args, opts),
        });
        await unregisterMcp(d);
        const result = await installService(d);
        assert.equal(result.status?.state, 'running');
      });
    }

    for (const text of [
      'claude: command not found',
      'Error: not found',
      'No MCP server named "other" in user scope',
      'No MCP server named "friday-old" in user scope',
      'boom',
    ]) {
      it(`still fails on ${JSON.stringify(text)}`, async () => {
        const { sys } = setup();
        const base = sys.deps();
        const d = sys.deps({
          run: (cmd, args, opts) =>
            cmd.endsWith('claude') && args[1] === 'remove'
              ? Promise.resolve(reply('', text))
              : base.run(cmd, args, opts),
        });
        await assert.rejects(unregisterMcp(d), McpRegistrationError);
      });
    }

    it('completes a second install from the partial state a failed registration left behind', async () => {
      const { sys, command } = setup();
      const base = sys.deps();
      const failing = sys.deps({
        run: (cmd, args, opts) =>
          cmd.endsWith('claude') && args[1] === 'remove'
            ? Promise.resolve(reply('', 'boom'))
            : base.run(cmd, args, opts),
      });
      await assert.rejects(installService(failing), /claude mcp remove failed[\s\S]*Run friday install again/);
      assert.equal(readInstallRecord(), null);
      assert.ok(sys.loaded.has(sys.label()));
      assert.ok(!fs.lstatSync(command).isSymbolicLink());
      const notRegistered = sys.deps({
        run: (cmd, args, opts) =>
          cmd.endsWith('claude') && args[1] === 'remove' ? Promise.resolve(reply('', real)) : base.run(cmd, args, opts),
      });
      const result = await installService(notRegistered);
      assert.equal(result.status?.state, 'running');
      assert.ok(readInstallRecord() !== null);
      assert.equal(sys.loaded.size, 1);
    });
  });
});
