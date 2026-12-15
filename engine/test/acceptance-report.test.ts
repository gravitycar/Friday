import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { scanText } from './support/repo-scan.js';
import {
  MANUAL_ITEMS,
  OPTIONAL_CHECKS,
  REQUIRED_CHECKS,
  renderReport,
  verdictOf,
  writeReport,
  type CheckResult,
} from '../scripts/acceptance/report.js';
import {
  newProbeHandle,
  openSession,
  recordResults,
  replaceResults,
  saveSession,
  stampOf,
  UsageError,
} from '../scripts/acceptance/session.js';
import { BARTLEBY_ATTEMPT_IDS, MAC_ATTEMPT_IDS } from '../scripts/acceptance/attempts.js';
import { makeSession, pass } from './support/acceptance.js';
import { restoreRoot, tempRoot } from './support/temp-root.js';

afterEach(() => restoreRoot());

const fullResults = (): CheckResult[] => [
  ...REQUIRED_CHECKS.map(pass),
  { id: 'live.pipeline', covers: [], host: 'gitlab', status: 'skipped', why: 'no pipeline' },
];

describe('required checks', () => {
  it('scopes every attempt id by host and kind so the same attempt never collides', () => {
    for (const id of MAC_ATTEMPT_IDS) assert.ok(REQUIRED_CHECKS.includes(`mac.attempt.${id}`), id);
    for (const id of BARTLEBY_ATTEMPT_IDS.ion) assert.ok(REQUIRED_CHECKS.includes(`bartleby-ion.attempt.${id}`), id);
    for (const id of BARTLEBY_ATTEMPT_IDS.settings)
      assert.ok(REQUIRED_CHECKS.includes(`bartleby-settings.attempt.${id}`), id);
    assert.equal(new Set(REQUIRED_CHECKS).size, REQUIRED_CHECKS.length);
  });

  it('requires the user-skills check, the audits, the pre-push check and every live check but pipeline', () => {
    for (const id of [
      'mac.user-skills',
      'audit.after-ion',
      'audit.orphan',
      'audit.after-settings',
      'prepush.push',
      'live.review',
      'live.comments',
      'live.fix',
      'live.rebase',
      'live.resume-wait',
      'live.resume-released',
    ]) {
      assert.ok(REQUIRED_CHECKS.includes(id), id);
    }
    assert.deepEqual([...OPTIONAL_CHECKS], ['live.pipeline']);
    assert.ok(!REQUIRED_CHECKS.includes('live.pipeline'));
  });
});

describe('verdict', () => {
  it('is not-ready for a partial session and lists the missing ids in order', () => {
    const s = makeSession({ results: REQUIRED_CHECKS.filter((id) => id.startsWith('mac.')).map(pass) });
    const v = verdictOf(s);
    assert.equal(v.verdict, 'not-ready');
    assert.deepEqual(
      v.missing,
      REQUIRED_CHECKS.filter((id) => !id.startsWith('mac.')),
    );
    assert.ok(v.missing.includes('prepush.push'));
    assert.ok(v.missing.includes('live.review'));
    assert.ok(v.missing.some((id) => id.startsWith('bartleby-ion.')));
  });

  it('is ready for full coverage with the optional pipeline check skipped', () => {
    const v = verdictOf(makeSession({ results: fullResults() }));
    assert.deepEqual(v, { verdict: 'ready', missing: [] });
  });

  it('is ready with no pipeline result at all', () => {
    const v = verdictOf(makeSession({ results: REQUIRED_CHECKS.map(pass) }));
    assert.equal(v.verdict, 'ready');
  });

  it('is not-ready when a required check is skipped', () => {
    const results = fullResults().map((r) => (r.id === 'live.fix' ? { ...r, status: 'skipped' as const } : r));
    const v = verdictOf(makeSession({ results }));
    assert.equal(v.verdict, 'not-ready');
    assert.deepEqual(v.missing, ['live.fix']);
  });

  it('is not-ready when any result failed, even an optional one', () => {
    const results = fullResults().map((r) => (r.id === 'live.pipeline' ? { ...r, status: 'fail' as const } : r));
    const v = verdictOf(makeSession({ results }));
    assert.equal(v.verdict, 'not-ready');
    assert.deepEqual(v.missing, []);
  });

  it('is not-ready for an unknown extra failure', () => {
    const results = [...fullResults(), { ...pass('mac.process'), status: 'fail' as const }];
    assert.equal(verdictOf(makeSession({ results })).verdict, 'not-ready');
  });

  it('is not-ready while an engine settings restore is pending', () => {
    const s = makeSession({ results: fullResults(), restore: { settings: { original: null }, jobs: {} } });
    assert.equal(verdictOf(s).verdict, 'not-ready');
  });

  it('is not-ready while an armed job is pending', () => {
    const s = makeSession({
      results: fullResults(),
      restore: { settings: null, jobs: { reviews: { enabled: false, mode: 'dry-run', schedule: null } } },
    });
    assert.equal(verdictOf(s).verdict, 'not-ready');
  });

  it('is ready again once the restore record is empty', () => {
    const s = makeSession({ results: fullResults(), restore: { settings: null, jobs: {} } });
    assert.equal(verdictOf(s).verdict, 'ready');
  });
});

describe('report files', () => {
  it('states Not ready for FRI-30 with missing ids, failures and pending restores', () => {
    const s = makeSession({
      results: [{ ...pass('mac.exit'), status: 'fail', why: 'ended with error' }],
      restore: {
        settings: { original: null },
        jobs: { rebases: { enabled: true, mode: 'dry-run', schedule: '0 8 * * 1-5' } },
      },
    });
    const text = renderReport(s, MANUAL_ITEMS);
    assert.match(text, /Verdict: not-ready/);
    assert.match(text, /Not ready for FRI-30/);
    assert.match(text, /- live\.review/);
    assert.match(text, /mac\.exit: ended with error/);
    assert.match(text, /engine settings/);
    assert.match(text, /job rebases/);
  });

  it('renders ready reports without the not-ready banner', () => {
    const text = renderReport(makeSession({ results: fullResults() }), MANUAL_ITEMS);
    assert.match(text, /Verdict: ready/);
    assert.ok(!text.includes('Not ready for FRI-30'));
  });

  it('renders one unchecked box per manual item and all six shipped items', () => {
    assert.equal(MANUAL_ITEMS.length, 6);
    const text = renderReport(makeSession(), MANUAL_ITEMS);
    const boxes = text.split('\n').filter((l) => l.startsWith('- [ ] '));
    assert.equal(boxes.length, MANUAL_ITEMS.length);
    assert.ok(!text.split('\n').some((l) => l.startsWith('- [x]')));
    for (const item of MANUAL_ITEMS) assert.ok(boxes.some((b) => b.includes(item.text)));
  });

  it('groups automated results under each acceptance criterion they cover', () => {
    const s = makeSession({ results: [{ ...pass('mac.attempt.edit'), covers: ['03 AT-2', '03 AT-4'] }] });
    const text = renderReport(s, []);
    assert.match(text, /### 03 AT-2\n\n- PASS mac\.attempt\.edit/);
    assert.match(text, /### 03 AT-4/);
  });

  it('writes report.json with verdict and missing, and report.md, both 0600', async () => {
    const s = makeSession({ results: [pass('mac.exit')] });
    const file = await writeReport(s, MANUAL_ITEMS);
    assert.equal(file, path.join(s.dir, 'report.md'));
    const json = JSON.parse(fs.readFileSync(path.join(s.dir, 'report.json'), 'utf8')) as {
      verdict: string;
      missing: string[];
      restoresPending: string[];
    };
    assert.equal(json.verdict, 'not-ready');
    assert.ok(json.missing.length > 0);
    assert.deepEqual(json.restoresPending, []);
    for (const f of ['report.json', 'report.md']) {
      assert.equal(fs.statSync(path.join(s.dir, f)).mode & 0o777, 0o600);
    }
  });

  it('writes a ready verdict for a complete session', async () => {
    const s = makeSession({ results: fullResults() });
    await writeReport(s);
    const json = JSON.parse(fs.readFileSync(path.join(s.dir, 'report.json'), 'utf8')) as { verdict: string };
    assert.equal(json.verdict, 'ready');
  });

  it('writes no fake token value from a why into either file when none was recorded', async () => {
    const s = makeSession({ results: [pass('mac.exit')] });
    await writeReport(s);
    const fake = 'glpat-' + 'q'.repeat(20); // gitleaks:allow
    for (const f of ['report.json', 'report.md', 'session.json']) {
      const p = path.join(s.dir, f);
      if (fs.existsSync(p)) assert.ok(!fs.readFileSync(p, 'utf8').includes(fake));
    }
  });
});

describe('session', () => {
  it('creates a 0700 session folder with a 0600 session.json and reopens the newest', async () => {
    const root = tempRoot();
    const a = await openSession({ create: true, now: () => new Date('2026-12-15T09:00:00Z') });
    assert.equal(a.stamp, '202612150900');
    assert.ok(a.dir.startsWith(root));
    assert.equal(fs.statSync(a.dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(a.dir, 'session.json')).mode & 0o777, 0o600);
    const b = await openSession({ create: true, now: () => new Date('2026-12-15T10:30:00Z') });
    const newest = await openSession();
    assert.equal(newest.stamp, b.stamp);
    assert.deepEqual(newest.handles, b.handles);
  });

  it('refuses a second session in the same minute with a UsageError', async () => {
    tempRoot();
    const now = () => new Date('2026-12-15T09:00:00Z');
    await openSession({ create: true, now });
    await assert.rejects(openSession({ create: true, now }), UsageError);
  });

  it('refuses to open a session when none exists', async () => {
    tempRoot();
    await assert.rejects(openSession(), UsageError);
  });

  it('round-trips saved changes', async () => {
    tempRoot();
    const s = await openSession({ create: true });
    s.probeMr = 12;
    s.results.push(pass('mac.exit'));
    await saveSession(s);
    const again = await openSession();
    assert.equal(again.probeMr, 12);
    assert.equal(again.results.length, 1);
  });

  it('formats stamps in UTC and makes distinct valid handles', () => {
    assert.equal(stampOf(new Date('2026-01-02T03:04:59Z')), '202601020304');
    const handles = new Set(Array.from({ length: 50 }, () => newProbeHandle()));
    assert.equal(handles.size, 50);
  });

  it('replaces earlier results by id, or by scope prefix', () => {
    const s = makeSession({ results: [pass('mac.exit'), pass('mac.init'), pass('audit.orphan')] });
    recordResults(s, [{ ...pass('mac.exit'), status: 'fail' }]);
    assert.equal(s.results.find((r) => r.id === 'mac.exit')?.status, 'fail');
    assert.equal(s.results.length, 3);
    replaceResults(s, ['mac'], [pass('mac.env')]);
    assert.deepEqual(s.results.map((r) => r.id).sort(), ['audit.orphan', 'mac.env']);
  });
});

describe('no forbidden calls in the harness sources', () => {
  it('has no merge, approve or close path in any acceptance script', () => {
    const dir = path.resolve(import.meta.dirname, '../../scripts/acceptance');
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.ts'));
    assert.ok(files.length > 0);
    for (const f of files) {
      const hits = scanText(f, fs.readFileSync(path.join(dir, f), 'utf8'));
      assert.deepEqual(hits, [], `${f}: ${JSON.stringify(hits)}`);
    }
  });
});
