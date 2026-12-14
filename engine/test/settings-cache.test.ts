import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createLogger } from '../src/log.js';
import { EngineSettingsUnavailableError } from '../src/scheduler/errors.js';
import { EngineSettingsCache } from '../src/settings-cache.js';
import { DEFAULT_ENGINE_SETTINGS } from '../src/settings/engine-settings.js';
import type { EngineSettingsFile } from '../src/settings/engine-settings.js';

function rig(load: () => Promise<EngineSettingsFile>): {
  cache: EngineSettingsCache;
  errors: Record<string, unknown>[];
} {
  const errors: Record<string, unknown>[] = [];
  const log = createLogger({
    name: 'test',
    sink: (l) => {
      const line = JSON.parse(l) as Record<string, unknown>;
      if (line['level'] === 'error') errors.push(line);
    },
  });
  return { cache: new EngineSettingsCache({ load, log }), errors };
}

describe('EngineSettingsCache', () => {
  it('throws before the first load finishes', () => {
    const { cache } = rig(() => Promise.resolve(DEFAULT_ENGINE_SETTINGS));
    assert.throws(() => cache.current(), EngineSettingsUnavailableError);
  });

  it('names the load error when the first load fails', async () => {
    const { cache, errors } = rig(() => Promise.reject(new Error('bad file')));
    await cache.refresh();
    assert.throws(() => cache.current(), /bad file/);
    assert.equal(errors.length, 1);
  });

  it('serves the loaded settings and picks up a later change', async () => {
    let settings = DEFAULT_ENGINE_SETTINGS;
    const { cache } = rig(() => Promise.resolve(settings));
    await cache.refresh();
    assert.equal(cache.current(), DEFAULT_ENGINE_SETTINGS);
    settings = { ...DEFAULT_ENGINE_SETTINGS, checkout_path: '/elsewhere' };
    await cache.refresh();
    assert.equal(cache.current().checkout_path, '/elsewhere');
  });

  it('keeps the last good copy on a failed refresh and logs each distinct message once', async () => {
    let message: string | null = null;
    const { cache, errors } = rig(() =>
      message === null ? Promise.resolve(DEFAULT_ENGINE_SETTINGS) : Promise.reject(new Error(message)),
    );
    await cache.refresh();
    message = 'first';
    await cache.refresh();
    await cache.refresh();
    message = 'second';
    await cache.refresh();
    assert.equal(cache.current(), DEFAULT_ENGINE_SETTINGS);
    assert.equal(errors.length, 2);
  });

  it('logs again for the same message after a good load in between', async () => {
    let fail = true;
    const { cache, errors } = rig(() =>
      fail ? Promise.reject(new Error('x')) : Promise.resolve(DEFAULT_ENGINE_SETTINGS),
    );
    await cache.refresh();
    fail = false;
    await cache.refresh();
    fail = true;
    await cache.refresh();
    assert.equal(errors.length, 2);
  });
});
