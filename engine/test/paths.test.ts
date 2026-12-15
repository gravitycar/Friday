import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  apiSocketPath,
  appSupportDir,
  dbPath,
  engineLogPath,
  engineStderrLogPath,
  engineStdoutLogPath,
  engineSettingsPath,
  ensureDir,
  expandHome,
  installRecordPath,
  InvalidRootError,
  logsDir,
  runFilesRoot,
  snapshotsRoot,
  SocketPathTooLongError,
  workRoot,
} from '../src/paths.js';
import { restoreRoot, tempRoot } from './support/temp-root.js';

describe('paths', () => {
  let savedHome: string | undefined;
  beforeEach(() => {
    savedHome = process.env['HOME'];
  });
  afterEach(() => {
    restoreRoot();
    if (savedHome === undefined) delete process.env['HOME'];
    else process.env['HOME'] = savedHome;
  });

  it('uses the standard macOS locations by default', () => {
    delete process.env['FRIDAY_ROOT'];
    const home = os.homedir();
    assert.equal(dbPath(), path.join(home, 'Library', 'Application Support', 'Friday', 'friday.db'));
    assert.equal(logsDir(), path.join(home, 'Library', 'Logs', 'Friday'));
    assert.ok(engineLogPath().endsWith('engine.log'));
    assert.ok(!dbPath().startsWith(path.join(home, '.friday')));
  });

  it('keeps the work root outside app support', () => {
    delete process.env['FRIDAY_ROOT'];
    assert.equal(workRoot(), path.join(os.homedir(), 'Library', 'Friday'));
    const root = tempRoot();
    assert.equal(workRoot(), path.join(root, 'work'));
  });

  it('puts the engine settings file in the app support folder', () => {
    tempRoot();
    assert.equal(engineSettingsPath(), path.join(appSupportDir(), 'settings.json'));
  });

  it('follows the override, read on each call', () => {
    const root = tempRoot();
    assert.equal(dbPath(), path.join(root, 'app-support', 'friday.db'));
    assert.equal(logsDir(), path.join(root, 'logs'));
    const second = tempRoot();
    assert.equal(appSupportDir(), path.join(second, 'app-support'));
  });

  it('rejects a relative override', () => {
    process.env['FRIDAY_ROOT'] = 'rel/dir';
    assert.throws(
      () => dbPath(),
      (e: Error) => e instanceof InvalidRootError && e.message.includes('rel/dir'),
    );
  });

  it('rejects an override inside the POC folder', () => {
    process.env['FRIDAY_ROOT'] = path.join(os.homedir(), '.friday', 'x');
    assert.throws(() => dbPath(), InvalidRootError);
  });

  it('creates nothing when computing paths', () => {
    const root = tempRoot();
    dbPath();
    logsDir();
    assert.deepEqual(fs.readdirSync(root), []);
  });

  it('ensureDir creates nested folders with owner-only mode', () => {
    const root = tempRoot();
    const dir = path.join(root, 'a', 'b');
    assert.equal(ensureDir(dir), dir);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  });

  it('ensureDir is idempotent on an existing folder', () => {
    const dir = path.join(tempRoot(), 'again');
    ensureDir(dir);
    assert.equal(ensureDir(dir), dir);
    assert.ok(fs.statSync(dir).isDirectory());
  });

  it('expands a leading tilde only', () => {
    const home = os.homedir();
    assert.equal(expandHome('~/a'), path.join(home, 'a'));
    assert.equal(expandHome('~'), home);
    assert.equal(expandHome('/abs'), '/abs');
    assert.equal(expandHome('rel'), 'rel');
  });

  it('puts the engine socket in the app support folder', () => {
    delete process.env['FRIDAY_ROOT'];
    assert.equal(apiSocketPath(), path.join(os.homedir(), 'Library', 'Application Support', 'Friday', 'engine.sock'));
    const root = tempRoot();
    assert.equal(apiSocketPath(), path.join(root, 'app-support', 'engine.sock'));
  });

  it('refuses a socket path too long for the operating system', () => {
    process.env['FRIDAY_ROOT'] = '/' + 'a'.repeat(119);
    assert.throws(
      () => apiSocketPath(),
      (e: Error) => e instanceof SocketPathTooLongError && /\d+ bytes/.test(e.message),
    );
  });
});

describe('run folders', () => {
  afterEach(() => {
    restoreRoot();
  });

  it('keeps run files in app support and snapshots under the work root', () => {
    const root = tempRoot();
    assert.equal(runFilesRoot(), path.join(root, 'app-support', 'runs'));
    assert.equal(snapshotsRoot(), path.join(root, 'work', 'snapshots'));
  });

  it('places the install record and launchd logs under the Friday folders', () => {
    const root = tempRoot();
    assert.equal(installRecordPath(), path.join(root, 'app-support', 'install.json'));
    assert.equal(engineStdoutLogPath(), path.join(root, 'logs', 'engine.stdout.log'));
    assert.equal(engineStderrLogPath(), path.join(root, 'logs', 'engine.stderr.log'));
  });
});
