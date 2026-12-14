import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { startProcess } from '../src/exec.js';
import { ROOT_ENV } from '../src/paths.js';
import { makeCheckout } from './support/job-fixtures.js';
import { restoreRoot, tempRoot } from './support/temp-root.js';

afterEach(restoreRoot);

const MAIN = path.join(import.meta.dirname, '..', 'src', 'main.js');

describe('engine process', () => {
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    it(`stays alive after start-up and exits 0 on ${signal} with the lock removed`, async () => {
      const root = tempRoot();
      const checkout = await makeCheckout({ 'jobs/.keep': '' });
      fs.mkdirSync(path.join(root, 'app-support'), { recursive: true });
      fs.writeFileSync(
        path.join(root, 'app-support', 'settings.json'),
        JSON.stringify({
          version: 1,
          run_limits: { mac: 2 },
          checkout_path: checkout,
          repos: [{ project: 'a/b', default_branch: 'main', test_only: true }],
        }),
      );
      const env = { PATH: process.env['PATH'] ?? '', HOME: root, [ROOT_ENV]: root };
      const child = startProcess(process.execPath, [MAIN], { env });
      const exited = child.result.then((r) => r.code);
      let early = false;
      void exited.then(() => {
        early = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 3000));
      assert.equal(early, false);
      const lock = path.join(root, 'app-support', 'engine.lock');
      assert.equal(fs.existsSync(lock), true);
      try {
        assert.ok(child.pid);
        process.kill(child.pid, signal);
        assert.equal(await exited, 0);
        assert.equal(fs.existsSync(lock), false);
      } finally {
        child.stop();
        await exited;
      }
      assert.throws(() => process.kill(child.pid as number, 0), { code: 'ESRCH' });
    });
  }
});
