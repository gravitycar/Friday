import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { ApiRefusal } from '../src/api/errors.js';
import {
  buildResumeCommand,
  DEFAULT_BARTLEBY_TARGET,
  RESUME_MARKER_ENV,
  shellQuote,
  type BartlebyResumeTarget,
} from '../src/api/resume.js';
import { runCommandOk } from '../src/exec.js';
import { refusal, testApi, type ApiRig, type ApiRigOptions } from './support/api.js';
import { restoreRoot } from './support/temp-root.js';

afterEach(restoreRoot);

const SESSION = '0b5e1c2d-7f3a-4e21-9c55-aa01bb02cc03';
const HANDLE = 'tk_abcdefghijklmnop';
const MAC_FOLDER = '/Users/mike/Library/Friday/worktrees/tk_x';
const REMOVED = "This run's folder was removed 7 days after the task closed.";

async function withRig(fn: (rig: ApiRig) => Promise<void>, o: ApiRigOptions = {}): Promise<void> {
  const rig = await testApi(o);
  try {
    await fn(rig);
  } finally {
    await rig.close();
  }
}

const sh = (script: string): Promise<string> => runCommandOk('/bin/sh', ['-c', script]);

async function syntaxOk(script: string): Promise<void> {
  await runCommandOk('/bin/sh', ['-n', '-c', script]);
}

const innerOfBartleby = (command: string): Promise<string> =>
  sh(`sudo() { printf '%s' "$6"; }; ssh() { shift 2; eval "$1"; }; ${command}`);

const localOf = (command: string): Promise<string> =>
  sh(`cd() { printf 'CD<%s>' "$1"; }; claude() { printf 'CLAUDE<%s %s>' "$1" "$2"; }; ${command}`);

describe('buildResumeCommand', () => {
  it('builds the Mac command with no marker', async () => {
    const r = buildResumeCommand(
      { host: 'mac', folder: MAC_FOLDER, session_id: SESSION },
      HANDLE,
      DEFAULT_BARTLEBY_TARGET,
    );
    assert.deepEqual(r, { host: 'mac', command: `cd '${MAC_FOLDER}' && claude --resume '${SESSION}'` });
    assert.ok(!r.command.includes(RESUME_MARKER_ENV));
    assert.equal(await localOf(r.command), `CD<${MAC_FOLDER}>CLAUDE<--resume ${SESSION}>`);
  });

  it('builds the Bartleby command that holds the marker for the life of the session', async () => {
    const folder = '/home/quickwin/runs/tk_x';
    const r = buildResumeCommand({ host: 'bartleby', folder, session_id: SESSION }, HANDLE, DEFAULT_BARTLEBY_TARGET);
    const held = `cd '${folder}' && FRIDAY_RESUME='${HANDLE}' exec claude --resume '${SESSION}'`;
    assert.equal(r.host, 'bartleby');
    assert.equal(r.command, `ssh -t bartleby.local ${shellQuote(`sudo -u quickwin -H bash -lc ${shellQuote(held)}`)}`);
    await syntaxOk(r.command);
    assert.equal(await innerOfBartleby(r.command), held);
    assert.equal(RESUME_MARKER_ENV, 'FRIDAY_RESUME');
  });

  it('uses the configured Bartleby host and user', () => {
    const target: BartlebyResumeTarget = { sshHost: 'build.example', user: 'bob' };
    const r = buildResumeCommand({ host: 'bartleby', folder: '/srv/x', session_id: SESSION }, HANDLE, target);
    assert.match(r.command, /^ssh -t build\.example 'sudo -u bob -H bash -lc /);
  });

  it('quotes a folder that holds a single quote so the shell sees the exact path', async () => {
    const folder = "/Users/mike/it's here/tk_x";
    const mac = buildResumeCommand({ host: 'mac', folder, session_id: SESSION }, HANDLE, DEFAULT_BARTLEBY_TARGET);
    assert.equal(await localOf(mac.command), `CD<${folder}>CLAUDE<--resume ${SESSION}>`);
    const bart = buildResumeCommand({ host: 'bartleby', folder, session_id: SESSION }, HANDLE, DEFAULT_BARTLEBY_TARGET);
    await syntaxOk(bart.command);
    assert.equal(
      await innerOfBartleby(bart.command),
      `cd ${shellQuote(folder)} && FRIDAY_RESUME='${HANDLE}' exec claude --resume '${SESSION}'`,
    );
  });

  it('refuses a Bartleby command for a handle that is not a task handle', () => {
    assert.throws(
      () =>
        buildResumeCommand(
          { host: 'bartleby', folder: '/srv/x', session_id: SESSION },
          'tk_x',
          DEFAULT_BARTLEBY_TARGET,
        ),
      (e) => e instanceof ApiRefusal && e.code === 'engine_error',
    );
  });

  const corrupt: [string, { host: 'mac' | 'bartleby'; folder: string; session_id: string | null }, string][] = [
    ['a session with a space', { host: 'mac', folder: '/x', session_id: 'a b' }, HANDLE],
    ['a missing session', { host: 'mac', folder: '/x', session_id: null }, HANDLE],
    ['a session that is too short', { host: 'mac', folder: '/x', session_id: 'abc' }, HANDLE],
    ['a session with a quote', { host: 'mac', folder: '/x', session_id: "abcdefgh'; rm" }, HANDLE],
    ['a relative folder', { host: 'mac', folder: 'runs/x', session_id: SESSION }, HANDLE],
    ['a folder with a newline', { host: 'mac', folder: '/x\ny', session_id: SESSION }, HANDLE],
    ['a folder with a NUL', { host: 'bartleby', folder: '/x\0y', session_id: SESSION }, HANDLE],
  ];
  for (const [name, run, handle] of corrupt) {
    it(`refuses ${name} as a corrupt record`, () => {
      assert.throws(
        () => buildResumeCommand(run, handle, DEFAULT_BARTLEBY_TARGET),
        (e) => e instanceof ApiRefusal && e.code === 'engine_error',
      );
    });
  }

  for (const target of [
    { sshHost: 'bad host', user: 'quickwin' },
    { sshHost: 'bartleby.local', user: "x'; id" },
  ]) {
    it(`refuses the Bartleby target ${JSON.stringify(target)}`, () => {
      assert.throws(
        () => buildResumeCommand({ host: 'bartleby', folder: '/srv/x', session_id: SESSION }, HANDLE, target),
        (e) => e instanceof ApiRefusal && e.code === 'engine_error',
      );
    });
  }
});

describe('tasks.resumeCommand', () => {
  it('returns the Mac command from the newest run that has a session', async () => {
    await withRig(async (rig) => {
      const t = rig.reviews(1);
      rig.withSession(t.handle, SESSION, { folder: MAC_FOLDER });
      rig.withSession(t.handle, null, { folder: '/Users/mike/Library/Friday/worktrees/other' });
      rig.store.tasks.escalate(t.handle, 'x');
      const row = (await rig.client.call('tasks.needsMe', {})).items[0];
      assert.ok(row?.actions.includes('resume'));
      const r = await rig.client.call('tasks.resumeCommand', { task: t.handle });
      assert.deepEqual(r, { host: 'mac', command: `cd '${MAC_FOLDER}' && claude --resume '${SESSION}'` });
      assert.ok(!r.command.includes('FRIDAY_RESUME'));
    });
  });

  it('prefers a later session over an earlier one', async () => {
    await withRig(async (rig) => {
      const t = rig.reviews(1);
      const first = '11111111-aaaa-bbbb';
      rig.withSession(t.handle, first);
      rig.withSession(t.handle, SESSION);
      const r = await rig.client.call('tasks.resumeCommand', { task: t.handle });
      assert.ok(r.command.includes(SESSION) && !r.command.includes(first));
    });
  });

  it('returns the Bartleby command with the marker for the task handle', async () => {
    await withRig(async (rig) => {
      const t = rig.reviews(1);
      const folder = '/home/quickwin/runs/tk_x';
      rig.withSession(t.handle, SESSION, { host: 'bartleby', folder });
      const r = await rig.client.call('tasks.resumeCommand', { task: t.handle });
      assert.equal(r.host, 'bartleby');
      assert.match(r.command, /^ssh -t bartleby\.local /);
      await syntaxOk(r.command);
      assert.equal(
        await innerOfBartleby(r.command),
        `cd '${folder}' && FRIDAY_RESUME='${t.handle}' exec claude --resume '${SESSION}'`,
      );
    });
  });

  it('uses the Bartleby target the engine was given', async () => {
    await withRig(
      async (rig) => {
        const t = rig.reviews(1);
        rig.withSession(t.handle, SESSION, { host: 'bartleby', folder: '/srv/x' });
        const r = await rig.client.call('tasks.resumeCommand', { task: t.handle });
        assert.match(r.command, /^ssh -t build\.example 'sudo -u bob -H bash -lc /);
      },
      { bartleby: { sshHost: 'build.example', user: 'bob' } },
    );
  });

  it('works for a closed task in the handled list', async () => {
    await withRig(async (rig) => {
      const t = rig.reviews(1);
      rig.withSession(t.handle, SESSION);
      rig.store.tasks.close(t.handle, 'done-auto');
      const handled = await rig.client.call('tasks.handled', {
        from: '2026-12-01T00:00:00.000Z',
        to: '2026-12-20T00:00:00.000Z',
      });
      assert.ok(handled.items[0]?.actions.includes('resume'));
      assert.equal((await rig.client.call('tasks.resumeCommand', { task: t.handle })).host, 'mac');
    });
  });

  it('refuses a task whose only run has no session, and a task with no run', async () => {
    await withRig(async (rig) => {
      const noSession = rig.reviews(1);
      rig.withSession(noSession.handle, null);
      rig.store.tasks.escalate(noSession.handle, 'x');
      const noRun = rig.store.tasks.escalate(rig.reviews(2).handle, 'x');
      for (const handle of [noSession.handle, noRun.handle]) {
        const err = await refusal(rig.client.call('tasks.resumeCommand', { task: handle }));
        assert.equal(err.code, 'not_allowed');
        assert.equal(err.message, 'This task has no session to resume.');
      }
      const rows = (await rig.client.call('tasks.needsMe', {})).items;
      assert.ok(rows.every((r) => !r.actions.includes('resume')));
    });
  });

  it('refuses an unknown handle with not_found', async () => {
    await withRig(async (rig) => {
      assert.equal(
        (await refusal(rig.client.call('tasks.resumeCommand', { task: 'tk_aaaaaaaaaaaaaaaa' }))).code,
        'not_found',
      );
    });
  });

  it('refuses a Mac run whose folder was removed, with the retention text', async () => {
    await withRig(async (rig) => {
      const t = rig.reviews(1);
      rig.withSession(t.handle, SESSION, { folder: MAC_FOLDER });
      rig.folders.delete(MAC_FOLDER);
      const err = await refusal(rig.client.call('tasks.resumeCommand', { task: t.handle }));
      assert.equal(err.code, 'not_allowed');
      assert.equal(err.message, REMOVED);
    });
  });

  it('asks the Bartleby folder check when one is supplied and builds without it otherwise', async () => {
    const seen: string[] = [];
    await withRig(
      async (rig) => {
        const t = rig.reviews(1);
        rig.withSession(t.handle, SESSION, { host: 'bartleby', folder: '/srv/gone' });
        const err = await refusal(rig.client.call('tasks.resumeCommand', { task: t.handle }));
        assert.equal(err.code, 'not_allowed');
        assert.equal(err.message, REMOVED);
        assert.deepEqual(seen, ['/srv/gone']);
      },
      {
        bartlebyFolderExists: (f) => {
          seen.push(f);
          return Promise.resolve(false);
        },
      },
    );
    await withRig(async (rig) => {
      const t = rig.reviews(1);
      rig.withSession(t.handle, SESSION, { host: 'bartleby', folder: '/srv/gone' });
      assert.equal((await rig.client.call('tasks.resumeCommand', { task: t.handle })).host, 'bartleby');
    });
  });

  it('answers engine_error for a corrupt session record', async () => {
    await withRig(async (rig) => {
      const t = rig.reviews(1);
      rig.withSession(t.handle, 'a b');
      const err = await refusal(rig.client.call('tasks.resumeCommand', { task: t.handle }));
      assert.equal(err.code, 'engine_error');
    });
  });
});
