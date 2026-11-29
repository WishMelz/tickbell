import { Temporal } from '@js-temporal/polyfill';

export type RepeatUnit = 'minute' | 'hour' | 'day' | 'month' | 'year';
export const REPEAT_UNITS: readonly RepeatUnit[] = ['minute', 'hour', 'day', 'month', 'year'];

export interface RepeatRule {
  every: number;
  unit: RepeatUnit;
  timezone: string;
  startsAt: number;
  /** Backup schedules store the original wall time separately, even on a DST gap day. */
  wallTime?: string;
}

export function calculateNextRun(previousScheduledAt: number, rule: RepeatRule): number {
  return calculateNextFutureRun(previousScheduledAt, previousScheduledAt, rule);
}

/** The next occurrence is strictly after both the previous occurrence and now. */
export function calculateNextFutureRun(previousScheduledAt: number, now: number, rule: RepeatRule): number {
  if (rule.unit === 'minute' || rule.unit === 'hour') {
    const step = rule.every * (rule.unit === 'minute' ? 60_000 : 3_600_000);
    return previousScheduledAt + Math.max(1, Math.floor((now - previousScheduledAt) / step) + 1) * step;
  }
  const zoned = (ms: number) => Temporal.Instant.fromEpochMilliseconds(ms).toZonedDateTimeISO(rule.timezone);
  const previous = zoned(previousScheduledAt).toPlainDate();
  const today = zoned(now).toPlainDate();
  const anchor = zoned(rule.startsAt);
  const time = rule.wallTime ? Temporal.PlainTime.from(rule.wallTime) : anchor.toPlainTime();
  const months = rule.every * (rule.unit === 'year' ? 12 : 1);
  const periods = rule.unit === 'day'
    ? Math.floor(previous.until(today, { largestUnit: 'days' }).days / rule.every)
    : Math.floor(((today.year - previous.year) * 12 + today.month - previous.month) / months);
  const occurrence = (n: number) => {
    let date: Temporal.PlainDate;
    if (rule.unit === 'day') {
      date = previous.add({ days: n * rule.every });
    } else {
      const month = previous.with({ day: 1 }).add({ months: n * months });
      date = month.with({ day: Math.min(anchor.day, month.daysInMonth) });
    }
    return date.toPlainDateTime(time).toZonedDateTime(rule.timezone, { disambiguation: 'compatible' }).epochMilliseconds;
  };
  const n = Math.max(1, periods);
  const candidate = occurrence(n);
  return candidate > now ? candidate : occurrence(n + 1);
}
