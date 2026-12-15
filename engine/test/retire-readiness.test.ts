import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { appSupportDir } from '../src/paths.js';
import { assertAcceptanceReady, NotReadyError } from '../scripts/retire-poc/readiness.js';
import { writeReport as writeHarnessReport, REQUIRED_CHECKS, type CheckResult } from '../scripts/acceptance/report.js';
import type { Session } from '../scripts/acceptance/session.js';
import { makeSession, pass } from './support/acceptance.js';
import { makeRig, writeReport } from './support/retire-rig.js';
import { restoreRoot, tempRoot } from './support/temp-root.js';
import { retireMac } from '../scripts/retire-poc/retire-mac.js';
import { run } from '../scripts/retire-poc/cli.js';
import { statePath } from '../scripts/retire-poc/deps.js';

describe('assertAcceptanceReady', () => {
  afterEach(restoreRoot);

  it('refuses when no acceptance session exists', async () => {
    tempRoot();
    await assert.rejects(
      assertAcceptanceReady(),
      (e) => e instanceof NotReadyError && /No acceptance report/.test(e.message),
    );
  });

  it('refuses an acceptance folder with no session folders in it', async () => {
    tempRoot();
    fs.mkdirSync(path.join(appSupportDir(), 'acceptance', 'scratch'), { recursive: true });
    fs.writeFileSync(path.join(appSupportDir(), 'acceptance', 'pending-restore.json'), '{}');
    await assert.rejects(assertAcceptanceReady(), /No acceptance report/);
  });

  it('refuses a session folder without report.json', async () => {
    tempRoot();
    fs.mkdirSync(path.join(appSupportDir(), 'acceptance', '202612150900'), { recursive: true });
    await assert.rejects(assertAcceptanceReady(), /report\.json is missing/);
  });

  it('refuses an unreadable report.json', async () => {
    tempRoot();
    const dir = writeReport('ready', '- [x] ok');
    fs.writeFileSync(path.join(dir, 'report.json'), '{not json');
    await assert.rejects(assertAcceptanceReady(), /report\.json is missing or unreadable/);
  });

  it('refuses a ready report whose report.md is missing', async () => {
    tempRoot();
    const dir = writeReport('ready', '- [x] ok');
    fs.rmSync(path.join(dir, 'report.md'));
    await assert.rejects(assertAcceptanceReady(), /report\.md is missing/);
  });

  for (const verdict of ['not-ready', 'partial', 'failed', '']) {
    it(`refuses the verdict "${verdict}"`, async () => {
      tempRoot();
      writeReport(verdict, '- [x] ok');
      await assert.rejects(
        assertAcceptanceReady(),
        (e) => e instanceof NotReadyError && e.message.includes(`the verdict is ${verdict}.`),
      );
    });
  }

  it('refuses a report with no verdict key', async () => {
    tempRoot();
    const dir = writeReport('ready', '- [x] ok');
    fs.writeFileSync(path.join(dir, 'report.json'), '{}');
    await assert.rejects(assertAcceptanceReady(), /verdict is undefined/);
  });

  it('refuses a report that says it is not ready even when the verdict says ready', async () => {
    tempRoot();
    writeReport('ready', 'Not ready for FRI-30\n- [x] ok');
    await assert.rejects(assertAcceptanceReady(), /says it is not ready/);
  });

  for (const body of ['- [ ] hook-timeout: probe it', '- [x] a\n- [ ] b', '* [ ] c']) {
    it(`refuses an unticked manual box in ${JSON.stringify(body)}`, async () => {
      tempRoot();
      writeReport('ready', body);
      await assert.rejects(assertAcceptanceReady(), /not ticked/);
    });
  }

  it('judges the newest session by name and names it, even when an older one is ready', async () => {
    tempRoot();
    writeReport('ready', '- [x] ok', '202612140900');
    const newest = writeReport('not-ready', 'Not ready for FRI-30', '202612150900');
    await assert.rejects(assertAcceptanceReady(), (e) => e instanceof NotReadyError && e.message.includes(newest));
  });

  it('passes a newer ready session over an older not-ready one', async () => {
    tempRoot();
    writeReport('not-ready', 'Not ready for FRI-30', '202612140900');
    writeReport('ready', '- [x] ok', '202612151000');
    const r = await assertAcceptanceReady();
    assert.equal(r.stamp, '202612151000');
    assert.ok(r.report.endsWith(path.join('202612151000', 'report.md')));
  });

  it('accepts an explicit root folder', async () => {
    const root = tempRoot();
    const other = path.join(root, 'elsewhere');
    fs.mkdirSync(path.join(other, '202612150900'), { recursive: true });
    fs.writeFileSync(path.join(other, '202612150900', 'report.json'), JSON.stringify({ verdict: 'ready' }));
    fs.writeFileSync(path.join(other, '202612150900', 'report.md'), '- [x] ok');
    assert.equal((await assertAcceptanceReady(other)).stamp, '202612150900');
  });
});

describe('assertAcceptanceReady on reports written by the acceptance harness', () => {
  afterEach(restoreRoot);

  async function produce(over: Partial<Session>): Promise<string> {
    tempRoot();
    const dir = path.join(appSupportDir(), 'acceptance', '202612150900');
    fs.mkdirSync(dir, { recursive: true });
    const session = makeSession({ dir, ...over });
    await writeHarnessReport(session);
    return dir;
  }

  const full = (): CheckResult[] => REQUIRED_CHECKS.map(pass);

  it('refuses a fully passing session until every manual box is ticked, then accepts it', async () => {
    const dir = await produce({ results: full() });
    await assert.rejects(assertAcceptanceReady(), /not ticked/);
    const md = path.join(dir, 'report.md');
    fs.writeFileSync(md, fs.readFileSync(md, 'utf8').replaceAll('[ ]', '[x]'));
    assert.equal((await assertAcceptanceReady()).stamp, '202612150900');
  });

  it('refuses a partial session that is missing required checks', async () => {
    await produce({ results: full().slice(1) });
    await assert.rejects(assertAcceptanceReady(), /not ready/);
  });

  it('refuses a session with a failed check', async () => {
    const failed: CheckResult = { id: 'extra', covers: [], host: 'mac', status: 'fail', why: 'boom' };
    await produce({ results: [...full(), failed] });
    await assert.rejects(assertAcceptanceReady(), /not ready/);
  });

  it('refuses a session with a pending restore, even with every check passing and every box ticked', async () => {
    const dir = await produce({
      results: full(),
      restore: { settings: { original: null }, jobs: {} },
    });
    const md = path.join(dir, 'report.md');
    fs.writeFileSync(md, fs.readFileSync(md, 'utf8').replaceAll('[ ]', '[x]'));
    await assert.rejects(assertAcceptanceReady(), /not ready/);
  });
});

describe('the readiness gate in each command', () => {
  afterEach(restoreRoot);

  it('stops the mac step before it changes anything or even saves state', async () => {
    const rig = makeRig();
    writeReport('partial', '- [x] ok');
    await assert.rejects(retireMac(rig.d, { yes: true, dropShortcutToken: true }), NotReadyError);
    assert.ok(fs.existsSync(rig.pocHome));
    assert.ok(!fs.existsSync(statePath()));
    assert.deepEqual(
      rig.calls.filter((c) => !c.startsWith('plutil')),
      [],
    );
  });

  it('stops the plan command', async () => {
    const rig = makeRig();
    await assert.rejects(run(['plan'], rig.d), NotReadyError);
    assert.deepEqual(rig.out, []);
  });
});
