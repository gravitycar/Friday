import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { AgentEnvError } from '../src/runs/errors.js';
import { buildAgentEnv, buildMacPath } from '../src/runs/agent-env.js';
import { sweepRunFiles } from '../src/runs/launcher.js';
import { fixtureLines } from './support/fake-claude.js';
import { makeRunRig } from './support/run-rig.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

const base = { host: 'mac' as const, home: '/h', user: 'u', path: '/bin', tmpdir: '/t' };

describe('agent environment extras', () => {
  it('adds a well-formed extra variable and refuses reserved, lower-case and Claude names', () => {
    assert.equal(buildAgentEnv({ ...base, extraEnv: { BASH_MAX_TIMEOUT_MS: '1' } })['BASH_MAX_TIMEOUT_MS'], '1');
    for (const name of ['PATH', 'HOME', 'lower', 'CLAUDE_X', 'MY_TOKEN'])
      assert.throws(() => buildAgentEnv({ ...base, extraEnv: { [name]: 'v' } }), AgentEnvError);
  });

  it('puts extra folders after the Claude folder and before the system folders', () => {
    assert.equal(buildMacPath('/c', ['/opt/homebrew/bin'], '/usr/bin'), '/c:/opt/homebrew/bin:/usr/bin');
    assert.throws(() => buildMacPath('/c', ['rel'], '/usr/bin'), AgentEnvError);
    assert.throws(() => buildMacPath('/c', ['/a:/b'], '/usr/bin'), AgentEnvError);
  });
});

describe('launcher extras', () => {
  it('gives the agent the extra path folders and variables', async () => {
    const rig = await makeRunRig();
    await rig.launcher({ lines: fixtureLines('success') }).run({
      task: rig.task,
      job: rig.job,
      extras: { pathDirs: ['/opt/homebrew/bin'], env: { BASH_MAX_TIMEOUT_MS: '1200000' } },
    });
    const env = fs.readFileSync(path.join(rig.dump, 'env'), 'utf8');
    assert.match(env, /^PATH=.*:\/opt\/homebrew\/bin:\/usr\/bin:/m);
    assert.match(env, /^BASH_MAX_TIMEOUT_MS=1200000$/m);
    await sweepRunFiles();
  });

  it('refuses a prompt value that clashes with a task value or with job_dir', async () => {
    for (const key of ['task_prompt', 'job_dir', 'task_ref']) {
      const rig = await makeRunRig();
      const report = await rig
        .launcher({ lines: fixtureLines('success') })
        .run({ task: rig.task, job: rig.job, extras: { promptValues: { [key]: 'x' } } });
      assert.equal(report?.outcome, 'failed');
      assert.match(report?.detail ?? '', new RegExp(key));
      assert.ok(!fs.existsSync(path.join(rig.dump, 'argv')));
    }
  });

  it('passes the reviewer plugin folder after the job plugin folder', async () => {
    const rig = await makeRunRig();
    await rig.launcher({ lines: fixtureLines('success') }).run({
      task: rig.task,
      job: rig.job,
      extras: {
        plugins: [{ dir: '/w/snap/reviewer-1', name: 'friday-reviewer', skills: ['code-reviewer-metarouter'] }],
      },
    });
    const argv = fs.readFileSync(path.join(rig.dump, 'argv'), 'utf8').split('\n');
    const dirs = argv.flatMap((a, i) => (a === '--plugin-dir' ? [argv[i + 1] ?? ''] : []));
    assert.equal(dirs.length, 2);
    assert.equal(dirs[1], '/w/snap/reviewer-1');
    assert.notEqual(dirs[0], dirs[1]);
  });
});
