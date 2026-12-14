import { Cron } from 'croner';
import { InvalidJobValueError } from './errors.js';

const FIELD_RE = /^[0-9,/*-]+$/;
const TZ_RE = /^[A-Za-z]+(?:[/_+-][A-Za-z0-9]+)*$/;

function build(expr: string, timezone: string): Cron {
  return new Cron(expr, { timezone, paused: true, mode: '5-part', domAndDow: false });
}

export function checkCron(expr: string): string | null {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5 || fields.some((f) => f === '')) {
    return 'a schedule needs exactly five fields: minute, hour, day of month, month, day of week';
  }
  const bad = fields.find((f) => !FIELD_RE.test(f));
  if (bad !== undefined) {
    return `"${bad}" is not allowed; use only numbers, *, commas, ranges and steps`;
  }
  let cron: Cron;
  try {
    cron = build(expr, 'UTC');
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  if (cron.nextRun(new Date()) === null) return 'this schedule never runs';
  return null;
}

export function checkTimezone(tz: string): string | null {
  const reason = `timezone "${tz}" is not a known time zone`;
  if (!TZ_RE.test(tz)) return reason;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    return reason;
  }
  return null;
}

export interface JobSchedule {
  nextAfter(after: Date): Date | null;
  nextRuns(count: number, after: Date): Date[];
}

export function createSchedule(expr: string, timezone: string): JobSchedule {
  const cronReason = checkCron(expr);
  if (cronReason !== null) throw new InvalidJobValueError(null, 'schedule', `schedule: ${cronReason}`);
  const tzReason = checkTimezone(timezone);
  if (tzReason !== null) throw new InvalidJobValueError(null, 'timezone', tzReason);
  const cron = build(expr, timezone);
  return {
    nextAfter: (after) => cron.nextRun(after),
    nextRuns: (count, after) => cron.nextRuns(count, after),
  };
}

export function nextRunTimes(expr: string, timezone: string, after: Date, count = 3): Date[] {
  return createSchedule(expr, timezone).nextRuns(count, after);
}
