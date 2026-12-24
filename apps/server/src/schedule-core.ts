/**
 * Schedule parsing and next-run calculation without I/O (`schedule-core.ts`).
 * Author: Tanner
 */
import type { ScheduleKind } from '@osmat/protocol';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const MAX_INTERVAL_MS = 366 * DAY_MS;
/** Covers 29 February across a skipped leap year. */
const CRON_HORIZON_DAYS = 366 * 8 + 2;

export class ScheduleError extends Error {}

export function parseDuration(raw: string): number {
  const text = raw.trim().toLowerCase();
  if (!/^(?:\d+[mhd])+$/.test(text)) throw new ScheduleError('时长格式应为 30m、2h 或 1d12h。');
  let total = 0;
  for (const [, amount, unit] of text.matchAll(/(\d+)([mhd])/g)) {
    total += Number(amount) * (unit === 'm' ? MINUTE_MS : unit === 'h' ? 60 * MINUTE_MS : DAY_MS);
  }
  if (total < MINUTE_MS || total > MAX_INTERVAL_MS) throw new ScheduleError('时长须在 1 分钟到 366 天之间。');
  return total;
}

interface CronField {
  values: Set<number>;
  wildcard: boolean;
}

export interface CronExpression {
  minute: CronField;
  hour: CronField;
  day: CronField;
  month: CronField;
  weekday: CronField;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

function parseField(raw: string, min: number, max: number, names: string[] = [], nameBase = 0): CronField {
  const fail = (): never => {
    throw new ScheduleError(`cron 字段 "${raw}" 无效，取值范围 ${min}-${max}。`);
  };
  const toNumber = (token: string): number => {
    const named = names.indexOf(token.toLowerCase());
    if (named >= 0) return named + nameBase;
    if (!/^\d+$/.test(token)) return fail();
    const value = Number(token);
    return value < min || value > max ? fail() : value;
  };
  const values = new Set<number>();
  for (const part of raw.split(',')) {
    const pieces = part.split('/');
    if (pieces.length > 2) fail();
    const [range = '', stepRaw] = pieces;
    const step = stepRaw === undefined ? 1 : /^\d+$/.test(stepRaw) ? Number(stepRaw) : 0;
    if (step < 1) fail();
    let start = min;
    let end = max;
    if (range !== '*') {
      const bounds = range.split('-');
      if (bounds.length > 2) fail();
      start = toNumber(bounds[0]!);
      end = bounds.length === 2 ? toNumber(bounds[1]!) : stepRaw === undefined ? start : max;
      if (end < start) fail();
    }
    for (let value = start; value <= end; value += step) values.add(value);
  }
  return { values, wildcard: raw.startsWith('*') };
}

export function parseCron(raw: string): CronExpression {
  const fields = raw.trim().split(/\s+/);
  if (fields.length !== 5) throw new ScheduleError('cron 表达式需要 5 个字段：分 时 日 月 周。');
  const weekday = parseField(fields[4]!, 0, 7, WEEKDAYS);
  if (weekday.values.delete(7)) weekday.values.add(0);
  return {
    minute: parseField(fields[0]!, 0, 59),
    hour: parseField(fields[1]!, 0, 23),
    day: parseField(fields[2]!, 1, 31),
    month: parseField(fields[3]!, 1, 12, MONTHS, 1),
    weekday,
  };
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function zoneFormatter(timezone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timezone);
  if (!formatter) {
    try {
      formatter = new Intl.DateTimeFormat('en-US', {
        timeZone: timezone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric',
      });
    } catch {
      throw new ScheduleError(`无法识别时区 "${timezone}"。`);
    }
    formatters.set(timezone, formatter);
  }
  return formatter;
}

/** Wall-clock time in `timezone`, encoded as if it were UTC. */
function wallClock(epochMs: number, timezone: string): number {
  const parts: Record<string, number> = {};
  for (const part of zoneFormatter(timezone).formatToParts(epochMs)) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  }
  return Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!);
}

/** Earliest instant showing this wall-clock time, or null when a DST jump skips it. */
function instantOf(wallMs: number, timezone: string): number | null {
  const candidates = [-DAY_MS, DAY_MS]
    .map((shift) => wallMs - (wallClock(wallMs + shift, timezone) - (wallMs + shift)))
    .filter((instant) => wallClock(instant, timezone) === wallMs);
  return candidates.length > 0 ? Math.min(...candidates) : null;
}

export function nextCronRun(expression: string, timezone: string, afterMs: number): number | null {
  const cron = parseCron(expression);
  const afterMinute = Math.floor(afterMs / MINUTE_MS) * MINUTE_MS;
  const firstDay = Math.floor(wallClock(afterMinute, timezone) / DAY_MS) * DAY_MS;
  const hours = [...cron.hour.values].sort((a, b) => a - b);
  const minutes = [...cron.minute.values].sort((a, b) => a - b);
  for (let offset = 0; offset < CRON_HORIZON_DAYS; offset += 1) {
    const day = new Date(firstDay + offset * DAY_MS);
    if (!cron.month.values.has(day.getUTCMonth() + 1)) continue;
    const dayHit = cron.day.values.has(day.getUTCDate());
    const weekdayHit = cron.weekday.values.has(day.getUTCDay());
    // Standard cron: when both day fields are restricted, either one matches.
    const matches = cron.day.wildcard || cron.weekday.wildcard ? dayHit && weekdayHit : dayHit || weekdayHit;
    if (!matches) continue;
    for (const hour of hours) {
      for (const minute of minutes) {
        const instant = instantOf(day.getTime() + (hour * 60 + minute) * MINUTE_MS, timezone);
        if (instant !== null && instant > afterMs) return instant;
      }
    }
  }
  return null;
}

/** Validates and returns the stored form; `at` accepts a delay such as `20m` or an ISO instant with an offset. */
export function normalizeSchedule(kind: ScheduleKind, raw: string, timezone: string, nowMs: number): string {
  const text = raw.trim();
  zoneFormatter(timezone);
  if (kind === 'every') {
    parseDuration(text);
    return text.toLowerCase();
  }
  if (kind === 'cron') {
    if (nextCronRun(text, timezone, nowMs) === null) throw new ScheduleError('这个 cron 表达式没有可执行的日期。');
    return text.replace(/\s+/g, ' ');
  }
  if (/^[\dmhd]+$/i.test(text)) return new Date(nowMs + parseDuration(text)).toISOString();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/i.test(text) || Number.isNaN(Date.parse(text))) {
    throw new ScheduleError('一次性任务的时间须带时区，例如 2026-12-26T09:00:00+08:00，或用 20m 表示多久以后。');
  }
  // Date.parse rolls impossible dates over, such as Feb 30 to Mar 2.
  const wallClock = text.slice(0, 16).toUpperCase();
  const wallMs = Date.parse(`${wallClock}Z`);
  if (Number.isNaN(wallMs) || new Date(wallMs).toISOString().slice(0, 16) !== wallClock) throw new ScheduleError('这个日期或时间不存在。');
  if (Date.parse(text) <= nowMs) throw new ScheduleError('一次性任务的时间已经过去。');
  return new Date(text).toISOString();
}

/** Missed intervals collapse into one run, so a long sleep never causes a burst. */
export function nextRun(kind: ScheduleKind, schedule: string, timezone: string, afterMs: number): number | null {
  if (kind === 'at') return Date.parse(schedule) > afterMs ? Date.parse(schedule) : null;
  if (kind === 'every') return afterMs + parseDuration(schedule);
  return nextCronRun(schedule, timezone, afterMs);
}
