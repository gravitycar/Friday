import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { acquireEngineLock } from '../src/engine-lock.js';
import { EngineAlreadyRunningError, EngineSettingsUnavailableError } from '../src/scheduler/errors.js';
import { EngineSettingsCache } from '../src/settings-cache.js';
import { DEFAULT_ENGINE_SETTINGS } from '../src/settings/engine-settings.js';
import { createLogger } from '../src/log.js';
import { restoreRoot, tempRoot } from './support/temp-root.js';

afterEach(restoreRoot);

describe('engine lock', () => {
  it('refuses a second engine while the first pid is alive', () => {
    const file = path.join(tempRoot(), 'engine.lock');
    const lock = acquireEngineLock(file);
    assert.throws(() => acquireEngineLock(file), EngineAlreadyRunningError);
    lock.release();
    acquireEngineLock(file).release();
  });

  it('replaces a stale pid file and leaves another pid file alone on release', () => {
    const file = path.join(tempRoot(), 'engine.lock');
    fs.writeFileSync(file, '2147483646');
    const lock = acquireEngineLock(file);
    fs.writeFileSync(file, '1');
    lock.release();
    assert.equal(fs.readFileSync(file, 'utf8'), '1');
  });
});

describe('EngineSettingsCache', () => {
  it('throws before a load and keeps the last good copy after a failure, logging once', async () => {
    const lines: string[] = [];
    const log = createLogger({ name: 't', sink: (l) => lines.push(l) });
    let fail = false;
    const cache = new EngineSettingsCache({
      log,
      load: () => (fail ? Promise.reject(new Error('bad file')) : Promise.resolve(DEFAULT_ENGINE_SETTINGS)),
    });
    assert.throws(() => cache.current(), EngineSettingsUnavailableError);
    await cache.refresh();
    fail = true;
    await cache.refresh();
    await cache.refresh();
    assert.equal(cache.current(), DEFAULT_ENGINE_SETTINGS);
    assert.equal(lines.length, 1);
  });
});
