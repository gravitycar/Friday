import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { runCommand } from '../src/exec.js';
import { readInstallRecord } from '../src/service/record.js';
import {
  CommandNameTakenError,
  installService,
  InstallPreflightError,
  PocAuditError,
  startService,
  uninstallService,
  NotInstalledError,
} from '../src/service/install.js';
import { renderLauncher } from '../src/service/launcher.js';
import { LABEL, renderPlist, servicePath } from '../src/service/launchd.js';
import { makeFakePoc } from './support/fake-poc.js';
import { FakeSystem } from './support/fake-system.js';
import { restoreRoot, tempRoot } from './support/temp-root.js';

function setup(opts: { plist?: string } = {}) {
  tempRoot();
  const sys = new FakeSystem();
  const poc = makeFakePoc(sys.home, opts);
  return { sys, poc, command: path.join(sys.home, '.local', 'bin', 'friday') };
}

describe('service install', () => {
  afterEach(restoreRoot);

  it('installs the plist, launcher, MCP entry and record, and keeps the POC reachable', async () => {
    const { sys, poc, command } = setup({ plist: 'friday' });
    const d = sys.deps();
    const result = await installService(d);
    assert.equal(result.status?.state, 'running');
    assert.ok(sys.loaded.has(sys.label()));
    assert.ok(fs.existsSync(path.join(sys.home, 'Library', 'LaunchAgents', `${LABEL}.plist`)));
    assert.ok(!fs.lstatSync(command).isSymbolicLink());
    const claude = sys.calls.filter((c) => c.cmd.endsWith('claude'));
    assert.deepEqual(
      claude.map((c) => c.args.slice(0, 2).join(' ')),
      ['mcp remove', 'mcp remove', 'mcp add'].slice(1),
    );
    assert.deepEqual(claude[1]?.args, ['mcp', 'add', '--scope', 'user', 'friday', '--', command, 'mcp']);
    assert.equal(readInstallRecord()?.poc_bin, poc.pocBin);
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
    assert.ok(sys.calls.every((c) => c.cmd !== 'sudo'));
    assert.ok(sys.calls.filter((c) => c.cmd === '/bin/launchctl').every((c) => !c.args.join(' ').includes('system')));
  });

  it('is safe to run twice and keeps the recorded POC', async () => {
    const { sys, poc } = setup();
    await installService(sys.deps());
    await installService(sys.deps());
    assert.equal(readInstallRecord()?.poc_bin, poc.pocBin);
  });

  it('refuses when a POC plist cannot be confirmed and writes nothing', async () => {
    const { sys, command } = setup({ plist: '/usr/bin/other' });
    await assert.rejects(installService(sys.deps()), PocAuditError);
    assert.ok(fs.lstatSync(command).isSymbolicLink());
    assert.equal(sys.calls.filter((c) => c.cmd.endsWith('claude')).length, 0);
  });

  it('refuses a command file it did not write', async () => {
    const { sys, command } = setup();
    fs.rmSync(command);
    fs.writeFileSync(command, '#!/bin/sh\necho mine\n');
    await assert.rejects(installService(sys.deps()), CommandNameTakenError);
  });

  it('fails preflight without claude and without a build', async () => {
    const { sys } = setup();
    await assert.rejects(installService(sys.deps({ claudeBin: null })), InstallPreflightError);
    await assert.rejects(installService(sys.deps({ uid: 0 })), InstallPreflightError);
    await assert.rejects(installService(sys.deps({ nodeVersion: '20.1.0' })), InstallPreflightError);
  });

  it('reports a silent engine as no status', async () => {
    const { sys } = setup();
    sys.engineAnswers = false;
    const result = await installService(sys.deps());
    assert.equal(result.status, null);
    assert.ok(sys.sleeps > 30);
  });

  it('uninstalls and restores the POC link', async () => {
    const { sys, poc, command } = setup();
    await installService(sys.deps());
    await uninstallService(sys.deps());
    assert.equal(sys.loaded.size, 0);
    assert.equal(fs.realpathSync(command), fs.realpathSync(poc.pocBin));
    assert.equal(readInstallRecord(), null);
  });

  it('starts a loaded or unloaded service and refuses when not installed', async () => {
    const { sys } = setup();
    sys.engineAnswers = false;
    await assert.rejects(startService(sys.deps()), NotInstalledError);
    await installService(sys.deps());
    sys.engineAnswers = false;
    sys.calls.length = 0;
    await startService(
      sys.deps({
        sleep: () => {
          sys.engineAnswers = true;
          return Promise.resolve();
        },
      }),
    );
    assert.ok(sys.calls.some((c) => c.args[0] === 'kickstart'));
  });

  it('renders a plist with an explicit PATH and no secrets', async () => {
    const pathEnv = servicePath('/h', '/n/bin/node', '/c/bin/claude');
    assert.ok(pathEnv.startsWith('/n/bin:/c/bin:/h/.local/bin'));
    assert.ok(!pathEnv.includes('shims'));
    const text = renderPlist({ nodePath: '/n/bin/node', repoRoot: '/r&r', home: '/h', pathEnv });
    assert.ok(text.includes('/r&amp;r/engine/dist/src/main.js'));
    const file = path.join(tempRoot(), 'x.plist');
    fs.writeFileSync(file, text);
    assert.equal((await runCommand('plutil', ['-lint', file])).code, 0);
    const json = JSON.parse((await runCommand('plutil', ['-convert', 'json', '-o', '-', file])).stdout) as {
      EnvironmentVariables: Record<string, string>;
      KeepAlive: boolean;
      RunAtLoad: boolean;
    };
    assert.deepEqual(Object.keys(json.EnvironmentVariables).sort(), ['HOME', 'LANG', 'PATH']);
    assert.ok(json.KeepAlive && json.RunAtLoad);
  });
});

describe('launcher', () => {
  afterEach(restoreRoot);

  async function run(pocBin: string | null, args: string[], env: Record<string, string> = {}) {
    const root = tempRoot();
    const cli = path.join(root, 'cli.js');
    fs.writeFileSync(cli, 'process.stdout.write("v1 " + JSON.stringify(process.argv.slice(2)));\n');
    const file = path.join(root, 'friday');
    fs.writeFileSync(file, renderLauncher({ nodePath: process.execPath, cliPath: cli, pocBin }), { mode: 0o755 });
    return runCommand('/bin/sh', [file, ...args], { env: { PATH: process.env['PATH'], ...env } });
  }

  it('routes commands between the POC and v1', async () => {
    const { poc } = setup();
    const cases: [string[], Record<string, string>, string][] = [
      [['act', 'reply', '--mr', '5'], {}, 'poc act reply --mr 5'],
      [['status'], {}, 'v1 ["status"]'],
      [['status', 'pipeline-watch'], {}, 'poc status pipeline-watch'],
      [['pause', '--all'], {}, 'poc pause --all'],
      [['resume'], {}, 'v1 ["resume"]'],
      [['status'], { FRIDAY_PROCESS: 'x' }, 'poc status'],
      [['poc', 'inbox'], {}, 'poc inbox'],
      [['mcp'], {}, 'v1 ["mcp"]'],
      [['act', 'a b'], {}, 'poc act a b'],
    ];
    for (const [args, env, expected] of cases) {
      assert.equal((await run(poc.pocBin, args, env)).stdout.trim(), expected, args.join(' '));
    }
    assert.equal((await run(null, ['act'])).stdout, 'v1 ["act"]');
  });

  it('passes the POC exit code and reports a missing POC', async () => {
    const { poc } = setup();
    assert.equal((await run(poc.pocBin, ['act'], { POC_EXIT: '7' })).code, 7);
    fs.rmSync(poc.pocBin);
    const r = await run(poc.pocBin, ['act']);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /The Friday POC is no longer at/);
  });
});
