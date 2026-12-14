import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { InvalidJobValueError } from '../src/jobs/errors.js';
import { checkCron, checkTimezone, createSchedule, nextRunTimes } from '../src/jobs/schedule.js';

const iso = (dates: Date[]): string[] => dates.map((d) => d.toISOString());

describe('checkCron', () => {
  const valid = ['0 8 * * *', '*/30 7-17 * * 1-5', '0 9 1 * 1', '0 0 * * 7'];
  for (const expr of valid) {
    it(`accepts ${expr}`, () => {
      assert.equal(checkCron(expr), null);
    });
  }
  const invalid = ['0 0 8 * * *', '@daily', '0 0 L * *', '0 8 * * MON', '0 8 * *', '', '61 * * * *', '0 0 ? * *'];
  for (const expr of invalid) {
    it(`rejects ${JSON.stringify(expr)}`, () => {
      assert.equal(typeof checkCron(expr), 'string');
    });
  }
  it('says an impossible date never runs', () => {
    assert.equal(checkCron('0 0 31 2 *'), 'this schedule never runs');
  });
  it('names the field croner objects to', () => {
    assert.match(checkCron('61 * * * *') ?? '', /minute/i);
  });
});

describe('checkTimezone', () => {
  for (const tz of ['America/Los_Angeles', 'UTC', 'Europe/Berlin']) {
    it(`accepts ${tz}`, () => {
      assert.equal(checkTimezone(tz), null);
    });
  }
  for (const tz of ['Pacific', '+01:00', 'Mars/Base', '', 'America/Los Angeles']) {
    it(`rejects ${JSON.stringify(tz)}`, () => {
      assert.match(checkTimezone(tz) ?? '', /not a known time zone/);
    });
  }
});

describe('schedule next runs', () => {
  const LA = 'America/Los_Angeles';

  it('lists weekday half-hours in local time', () => {
    const runs = nextRunTimes('*/30 7-17 * * 1-5', LA, new Date('2026-12-14T00:00:00Z'));
    assert.deepEqual(iso(runs), ['2026-12-14T15:00:00.000Z', '2026-12-14T15:30:00.000Z', '2026-12-14T16:00:00.000Z']);
  });

  it('skips the weekend', () => {
    const after = new Date('2026-12-19T01:45:00Z');
    const next = createSchedule('*/30 7-17 * * 1-5', LA).nextAfter(after);
    assert.equal(next?.toISOString(), '2026-12-21T15:00:00.000Z');
  });

  it('treats day of month and day of week as either-or', () => {
    const runs = nextRunTimes('0 9 1 * 1', 'UTC', new Date('2026-12-28T00:00:00Z'), 2);
    assert.deepEqual(iso(runs), ['2026-12-28T09:00:00.000Z', '2027-01-01T09:00:00.000Z']);
  });

  it('runs a skipped spring-forward time at 03:00 once', () => {
    const runs = nextRunTimes('30 2 * * *', LA, new Date('2027-03-13T12:00:00Z'), 2);
    assert.deepEqual(iso(runs), ['2027-03-14T10:00:00.000Z', '2027-03-15T09:30:00.000Z']);
  });

  it('runs a repeated fall-back time once', () => {
    const runs = nextRunTimes('30 1 * * *', LA, new Date('2026-11-01T00:00:00Z'), 2);
    assert.deepEqual(iso(runs), ['2026-11-01T08:30:00.000Z', '2026-11-02T09:30:00.000Z']);
  });

  it('never returns the time it was asked after', () => {
    const at = new Date('2026-12-14T15:00:00Z');
    const runs = nextRunTimes('*/30 7-17 * * 1-5', LA, at, 1);
    assert.equal(runs[0]?.toISOString(), '2026-12-14T15:30:00.000Z');
    assert.equal(createSchedule('*/30 7-17 * * 1-5', LA).nextAfter(at)?.toISOString(), '2026-12-14T15:30:00.000Z');
  });

  it('refuses a bad expression or zone with an invalid value error', () => {
    assert.throws(() => createSchedule('nope', LA), InvalidJobValueError);
    assert.throws(() => createSchedule('0 8 * * *', 'Mars/Base'), InvalidJobValueError);
  });
});
