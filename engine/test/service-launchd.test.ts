import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { runCommand, type ExecResult } from '../src/exec.js';
import { logsDir, engineStderrLogPath, engineStdoutLogPath } from '../src/paths.js';
import { installService } from '../src/service/install.js';
import {
  bootout,
  bootstrap,
  domain,
  kickstart,
  LABEL,
  LaunchctlError,
  plistPath,
  renderPlist,
  serviceState,
  servicePath,
} from '../src/service/launchd.js';
import { makeFakePoc } from './support/fake-poc.js';
import { FakeSystem } from './support/fake-system.js';
import { restoreRoot, tempRoot } from './support/temp-root.js';

function res(code: number, stdout = '', stderr = ''): ExecResult {
  return { code, signal: null, stdout, stderr, timedOut: false, aborted: false, overflowed: false };
}

describe('launchd service', () => {
  afterEach(restoreRoot);

  it('renders the keys the service depends on', async () => {
    tempRoot();
    const sys = new FakeSystem();
    makeFakePoc(sys.home);
    const d = sys.deps();
    await installService(d);
    const out = await runCommand('plutil', ['-convert', 'json', '-o', '-', plistPath(sys.home)]);
    const json = JSON.parse(out.stdout) as Record<string, unknown>;
    assert.equal(json['Label'], LABEL);
    assert.equal(json['RunAtLoad'], true);
    assert.equal(json['KeepAlive'], true);
    assert.equal(json['ThrottleInterval'], 30);
    assert.equal(json['ExitTimeOut'], 30);
    assert.equal(json['ProcessType'], 'Standard');
    assert.deepEqual(json['ProgramArguments'], [d.nodePath, path.join(d.repoRoot, 'engine/dist/src/main.js')]);
    assert.equal(json['WorkingDirectory'], path.join(d.repoRoot, 'engine'));
    assert.equal(json['StandardOutPath'], engineStdoutLogPath());
    assert.equal(json['StandardErrorPath'], engineStderrLogPath());
    assert.equal(path.dirname(engineStdoutLogPath()), logsDir());
    assert.equal(path.dirname(engineStderrLogPath()), logsDir());
  });

  it('uses a label apart from the proof-of-concept jobs', () => {
    assert.ok(!LABEL.startsWith('com.mike.friday.'));
    assert.equal(LABEL, 'com.gravitycar.friday.engine');
  });

  it('builds an explicit PATH with node and claude first, no shims and no duplicates', () => {
    const p = servicePath('/h', '/n/bin/node', '/c/bin/claude');
    const parts = p.split(':');
    assert.deepEqual(parts.slice(0, 3), ['/n/bin', '/c/bin', '/h/.local/bin']);
    assert.ok(p.endsWith('/usr/bin:/bin:/usr/sbin:/sbin'));
    assert.equal(new Set(parts).size, parts.length);
    assert.ok(!p.includes('shims'));
    const same = servicePath('/h', '/usr/local/bin/node', '/usr/local/bin/claude').split(':');
    assert.equal(new Set(same).size, same.length);
  });

  it('puts only PATH, HOME and LANG in the environment', async () => {
    const file = path.join(tempRoot(), 'e.plist');
    fs.writeFileSync(file, renderPlist({ nodePath: '/n/node', repoRoot: '/r', home: '/h', pathEnv: '/a:/b' }));
    const json = JSON.parse((await runCommand('plutil', ['-convert', 'json', '-o', '-', file])).stdout) as {
      EnvironmentVariables: Record<string, string>;
    };
    assert.deepEqual(Object.keys(json.EnvironmentVariables).sort(), ['HOME', 'LANG', 'PATH']);
    assert.equal(json.EnvironmentVariables['PATH'], '/a:/b');
  });

  it('escapes a repo path holding markup characters', async () => {
    const file = path.join(tempRoot(), 'x.plist');
    const text = renderPlist({ nodePath: '/n/node', repoRoot: '/a&b<c>"d', home: '/h', pathEnv: '/a' });
    fs.writeFileSync(file, text);
    assert.match(text, /\/a&amp;b&lt;c&gt;&quot;d\/engine\/dist\/src\/main\.js/);
    assert.equal((await runCommand('plutil', ['-lint', file])).code, 0);
  });

  it('waits for bootout until the service is gone', async () => {
    tempRoot();
    const sys = new FakeSystem();
    let prints = 0;
    const calls: string[] = [];
    const d = sys.deps({
      run: (cmd, args) => {
        calls.push(args[0] ?? '');
        if (args[0] === 'bootout') return Promise.resolve(res(0));
        prints += 1;
        return Promise.resolve(prints <= 3 ? res(0, 'pid = 9\n') : res(113));
      },
    });
    await bootout(d, LABEL);
    assert.equal(prints, 4);
    assert.equal(sys.sleeps, 3);
    assert.equal(calls[0], 'bootout');
  });

  it('accepts a bootout of a service that is not loaded', async () => {
    for (const code of [3, 113]) {
      const d = new FakeSystem().deps({
        run: (_c, args) => Promise.resolve(args[0] === 'bootout' ? res(code) : res(113)),
      });
      await bootout(d, LABEL);
    }
  });

  it('fails a bootout that exits with another code or never unloads', async () => {
    const bad = new FakeSystem().deps({ run: () => Promise.resolve(res(5, '', 'denied')) });
    await assert.rejects(
      bootout(bad, LABEL),
      (e: Error) => e instanceof LaunchctlError && /exited 5: denied/.test(e.message),
    );
    const stuck = new FakeSystem().deps({
      run: (_c, args) => Promise.resolve(args[0] === 'bootout' ? res(0) : res(0, 'pid = 1\n')),
    });
    await assert.rejects(bootout(stuck, LABEL), /still loaded/);
  });

  it('fails a bootstrap and a kickstart that exit non-zero', async () => {
    const d = new FakeSystem().deps({ run: () => Promise.resolve(res(37, '', 'boom')) });
    await assert.rejects(bootstrap(d, '/x.plist'), LaunchctlError);
    await assert.rejects(kickstart(d), LaunchctlError);
  });

  it('reads pid and last exit, and leaves a missing field null', async () => {
    const mk = (stdout: string, code = 0) => new FakeSystem().deps({ run: () => Promise.resolve(res(code, stdout)) });
    assert.deepEqual(await serviceState(mk('\tpid = 4211\n\tlast exit code = 0\n')), {
      loaded: true,
      pid: 4211,
      lastExit: 0,
    });
    assert.deepEqual(await serviceState(mk('state = waiting\n')), { loaded: true, pid: null, lastExit: null });
    assert.deepEqual(await serviceState(mk('', 113)), { loaded: false, pid: null, lastExit: null });
  });

  it('only talks to the user domain and never uses sudo', async () => {
    tempRoot();
    const sys = new FakeSystem();
    makeFakePoc(sys.home, { plist: 'friday' });
    await installService(sys.deps());
    const ctl = sys.calls.filter((c) => c.cmd === '/bin/launchctl');
    assert.ok(ctl.length > 0);
    const dom = domain(process.getuid?.() ?? 501);
    for (const c of ctl) {
      assert.match(c.args.join(' '), new RegExp(`${dom.replace('/', '\\/')}`));
      assert.ok(!/system/.test(c.args.join(' ')));
    }
    assert.ok(sys.calls.every((c) => c.cmd !== 'sudo' && !c.args.includes('sudo')));
  });
});
