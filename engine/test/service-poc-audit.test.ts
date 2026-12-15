import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { auditPoc, repointPoc, type PocEntry } from '../src/service/poc-audit.js';
import { LAUNCHER_MARKER } from '../src/service/launcher.js';
import { installRecordPath, ensureDir } from '../src/paths.js';
import { makeFakePoc, type FakePoc } from './support/fake-poc.js';
import { FakeSystem } from './support/fake-system.js';
import { restoreRoot, tempRoot } from './support/temp-root.js';

function setup(opts: { plist?: string } = {}) {
  tempRoot();
  const sys = new FakeSystem();
  const poc = makeFakePoc(sys.home, opts);
  return { sys, poc };
}

function swiftbar(sys: FakeSystem, poc: FakePoc, extra: Record<string, string> = {}): string {
  const dir = path.join(sys.home, 'swiftbar');
  fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(path.join(poc.pocDir, 'inbox', 'friday.1m.sh'), path.join(dir, 'friday.1m.sh'));
  for (const [name, text] of Object.entries(extra)) fs.writeFileSync(path.join(dir, name), text);
  sys.swiftbarDir = dir;
  return dir;
}

function find(entries: PocEntry[], kind: PocEntry['kind']): PocEntry[] {
  return entries.filter((e) => e.kind === kind);
}

function snapshot(dir: string): string {
  const h = crypto.createHash('sha256');
  const walk = (d: string): void => {
    for (const name of fs.readdirSync(d).sort()) {
      const full = path.join(d, name);
      const st = fs.lstatSync(full);
      h.update(`${full}:${st.mtimeMs}:${st.isSymbolicLink() ? fs.readlinkSync(full) : ''}`);
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) h.update(fs.readFileSync(full));
    }
  };
  walk(dir);
  return h.digest('hex');
}

describe('POC audit', () => {
  afterEach(restoreRoot);

  it('finds a healthy POC and blocks nothing', async () => {
    const { sys, poc } = setup();
    swiftbar(sys, poc);
    const a = await auditPoc(sys.deps());
    assert.equal(a.pocBin, poc.pocBin);
    assert.equal(find(a.entries, 'agent-env')[0]?.status, 'reaches-poc');
    assert.equal(find(a.entries, 'swiftbar')[0]?.status, 'reaches-poc');
    assert.equal(find(a.entries, 'path')[0]?.status, 'forwarded');
    assert.deepEqual(a.blocking, []);
  });

  it('accepts a plist that already calls the POC by absolute path', async () => {
    const { sys, poc } = setup();
    makeFakePocPlist(sys.home, poc.pocBin);
    const a = await auditPoc(sys.deps());
    assert.equal(find(a.entries, 'launchd')[0]?.status, 'reaches-poc');
    assert.deepEqual(a.blocking, []);
  });

  it('repoints a plist that calls bare friday and reloads it when loaded', async () => {
    const { sys, poc } = setup({ plist: 'friday' });
    const label = 'com.mike.friday.pipeline-watch';
    sys.loaded.add(`gui/${process.getuid?.() ?? 501}/${label}`);
    const d = sys.deps();
    const a = await auditPoc(d);
    assert.equal(find(a.entries, 'launchd')[0]?.status, 'repoint');
    assert.deepEqual(a.blocking, []);
    sys.calls.length = 0;
    await repointPoc(d, a);
    const file = path.join(sys.home, 'Library/LaunchAgents', `${label}.plist`);
    assert.deepEqual(sys.calls[0], {
      cmd: 'plutil',
      args: ['-replace', 'ProgramArguments.0', '-string', poc.pocBin, file],
    });
    const verbs = sys.calls.filter((c) => c.cmd === '/bin/launchctl').map((c) => c.args[0]);
    assert.ok(verbs.indexOf('bootout') >= 0 && verbs.indexOf('bootout') < verbs.indexOf('bootstrap'));
  });

  it('repoints a plist that is not loaded without touching launchctl bootstrap', async () => {
    const { sys } = setup({ plist: 'friday' });
    const d = sys.deps();
    await repointPoc(d, await auditPoc(d));
    const verbs = sys.calls.filter((c) => c.cmd === '/bin/launchctl').map((c) => c.args[0]);
    assert.deepEqual(verbs, ['print']);
  });

  it('treats a plist calling another program as unconfirmed and blocking', async () => {
    const { sys } = setup({ plist: '/usr/bin/other' });
    const a = await auditPoc(sys.deps());
    assert.equal(find(a.entries, 'launchd')[0]?.status, 'unconfirmed');
    assert.equal(a.blocking.length, 1);
  });

  it('treats an unreadable plist as unconfirmed', async () => {
    const { sys } = setup();
    const dir = path.join(sys.home, 'Library/LaunchAgents');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'com.mike.friday.broken.plist'), 'not a plist');
    const a = await auditPoc(sys.deps());
    assert.equal(a.blocking[0]?.status, 'unconfirmed');
  });

  it('treats a runner without the PATH prefix as unconfirmed', async () => {
    const { sys, poc } = setup();
    fs.writeFileSync(path.join(poc.pocDir, 'dist/src/runner.js'), 'PATH: process.env.PATH\n');
    const a = await auditPoc(sys.deps());
    assert.equal(find(a.entries, 'agent-env')[0]?.status, 'unconfirmed');
    assert.equal(a.blocking.length, 1);
  });

  it('treats a missing dist folder as not built and not blocking', async () => {
    const { sys, poc } = setup();
    fs.rmSync(path.join(poc.pocDir, 'dist'), { recursive: true });
    const a = await auditPoc(sys.deps());
    assert.equal(find(a.entries, 'agent-env')[0]?.status, 'not-built');
    assert.deepEqual(a.blocking, []);
  });

  it('treats a foreign SwiftBar plugin that mentions friday as unconfirmed', async () => {
    const { sys, poc } = setup();
    swiftbar(sys, poc, { 'other.1m.sh': '#!/bin/sh\nfriday status\n', 'clock.1m.sh': '#!/bin/sh\ndate\n' });
    const a = await auditPoc(sys.deps());
    const sb = find(a.entries, 'swiftbar');
    assert.equal(sb.length, 2);
    assert.deepEqual(
      a.blocking.map((e) => path.basename(e.where)),
      ['other.1m.sh'],
    );
  });

  it('treats a POC-named plugin that lost its locating line as unconfirmed', async () => {
    const { sys, poc } = setup();
    fs.writeFileSync(path.join(poc.pocDir, 'inbox/friday.1m.sh'), '#!/bin/sh\nfriday status\n');
    swiftbar(sys, poc);
    const a = await auditPoc(sys.deps());
    assert.equal(find(a.entries, 'swiftbar')[0]?.status, 'unconfirmed');
  });

  it('has no SwiftBar entries when the setting is missing', async () => {
    const { sys } = setup();
    sys.swiftbarDir = null;
    const a = await auditPoc(sys.deps());
    assert.deepEqual(find(a.entries, 'swiftbar'), []);
  });

  it('finds no POC and reports no entries when none exists', async () => {
    tempRoot();
    const sys = new FakeSystem();
    const a = await auditPoc(sys.deps());
    assert.deepEqual(a, { pocBin: null, entries: [], blocking: [] });
  });

  it('reuses the recorded POC only when it still exists', async () => {
    tempRoot();
    const sys = new FakeSystem();
    const command = path.join(sys.home, '.local/bin/friday');
    fs.mkdirSync(path.dirname(command), { recursive: true });
    fs.writeFileSync(command, `#!/bin/sh\n${LAUNCHER_MARKER}\nexit 0\n`, { mode: 0o755 });
    const elsewhere = path.join(sys.home, 'elsewhere', 'friday');
    fs.mkdirSync(path.dirname(elsewhere), { recursive: true });
    fs.writeFileSync(elsewhere, '#!/bin/sh\n', { mode: 0o755 });
    const write = (poc: string | null) => {
      ensureDir(path.dirname(installRecordPath()));
      fs.writeFileSync(
        installRecordPath(),
        JSON.stringify({
          version: 1,
          label: 'l',
          plist: 'p',
          node: 'n',
          repo_root: 'r',
          command,
          poc_bin: poc,
          path_env: 'x',
          installed_at: 't',
        }),
      );
    };
    write(elsewhere);
    assert.equal((await auditPoc(sys.deps())).pocBin, elsewhere);
    fs.rmSync(elsewhere);
    assert.equal((await auditPoc(sys.deps())).pocBin, null);
    write(null);
    assert.equal((await auditPoc(sys.deps())).pocBin, null);
  });

  it('is read-only', async () => {
    const { sys, poc } = setup({ plist: 'friday' });
    swiftbar(sys, poc);
    const before = snapshot(sys.home);
    await auditPoc(sys.deps());
    assert.equal(snapshot(sys.home), before);
    for (const c of sys.calls) {
      assert.ok(
        (c.cmd === 'plutil' && c.args[0] === '-convert') || (c.cmd === 'defaults' && c.args[0] === 'read'),
        `${c.cmd} ${c.args.join(' ')}`,
      );
    }
  });
});

function makeFakePocPlist(home: string, program: string): void {
  const dir = path.join(home, 'Library', 'LaunchAgents');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'com.mike.friday.abs.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>Label</key><string>com.mike.friday.abs</string><key>ProgramArguments</key><array><string>${program}</string></array></dict></plist>\n`,
  );
}
