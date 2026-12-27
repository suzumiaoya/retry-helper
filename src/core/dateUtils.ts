/**
 * Pure, timezone-safe local date/time utilities shared across all core modules.
 *
 * Conventions:
 * - Local date strings use 'YYYY-MM-DD'.
 * - Local datetime strings use 'YYYY-MM-DDTHH:mm:ss' (no 'Z' suffix; interpreted in local time).
 * - Time-of-day strings use 'HH:mm' (00:00..24:00).
 * - DayOfWeek uses 1 = Monday .. 7 = Sunday.
 */

import type { DayOfWeek } from './types';

const MS_PER_MINUTE = 60_000;
const MS_PER_DAY = 86_400_000;

function pad2(n: number): string {
  return String(Math.trunc(n)).padStart(2, '0');
}

function pad4(n: number): string {
  return String(Math.trunc(n)).padStart(4, '0');
}

function toDate(input: Date | string): Date {
  if (input instanceof Date) {
    if (Number.isNaN(input.getTime())) {
      throw new Error('Invalid Date instance');
    }
    return input;
  }
  return parseLocalDateTime(input);
}

/**
 * Format a Date as a local calendar date string 'YYYY-MM-DD'.
 */
export function formatLocalDate(date: Date): string {
  if (Number.isNaN(date.getTime())) {
    throw new Error('Invalid Date passed to formatLocalDate');
  }
  return `${pad4(date.getFullYear())}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/**
 * Parse a 'YYYY-MM-DD' string (or date prefix of an ISO string) into a local Date at 00:00:00.000.
 * Never interprets date-only strings as UTC.
 */
export function parseLocalDate(dateStr: string): Date {
  const trimmed = dateStr.trim();
  const match = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:$|T|\s)/.exec(trimmed);
  if (!match) {
    throw new Error(`Invalid local date string: "${dateStr}"`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const result = new Date(year, month - 1, day, 0, 0, 0, 0);
  if (
    result.getFullYear() !== year ||
    result.getMonth() !== month - 1 ||
    result.getDate() !== day
  ) {
    throw new Error(`Calendar date out of range: "${dateStr}"`);
  }
  return result;
}

/**
 * Format a Date as a local ISO datetime string 'YYYY-MM-DDTHH:mm:ss'.
 */
export function formatLocalDateTime(date: Date): string {
  if (Number.isNaN(date.getTime())) {
    throw new Error('Invalid Date passed to formatLocalDateTime');
  }
  return `${formatLocalDate(date)}T${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

/**
 * Parse a local ISO datetime string ('YYYY-MM-DDTHH:mm:ss', 'YYYY-MM-DDTHH:mm',
 * 'YYYY-MM-DD HH:mm:ss', or 'YYYY-MM-DD') into a local Date.
 * If the string carries an explicit timezone offset ('Z' or '±HH:mm'), converts it accurately to local Date.
 */
export function parseLocalDateTime(dtStr: string): Date {
  const trimmed = dtStr.trim();

  // Explicit timezone suffix (Z or +HH:mm / -HH:mm) -> let JS convert UTC/offset to local Date
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)) {
    const parsed = new Date(trimmed);
    if (Number.isNaN(parsed.getTime())) {
      throw new Error(`Invalid zoned datetime string: "${dtStr}"`);
    }
    return parsed;
  }

  // Date-only
  if (/^\d{4}-\d{1,2}-\d{1,2}$/.test(trimmed)) {
    return parseLocalDate(trimmed);
  }

  // Local datetime without timezone
  const match =
    /^(\d{4})-(\d{1,2})-(\d{1,2})[T\s](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/.exec(
      trimmed
    );
  if (!match) {
    throw new Error(`Invalid local datetime string: "${dtStr}"`);
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hours = Number(match[4]);
  const minutes = Number(match[5]);
  const seconds = match[6] ? Number(match[6]) : 0;
  const ms = match[7] ? Number(match[7].padEnd(3, '0')) : 0;

  // Support '24:00:00' as midnight of the next day
  if (hours === 24 && minutes === 0 && seconds === 0 && ms === 0) {
    const base = parseLocalDate(`${pad4(year)}-${pad2(month)}-${pad2(day)}`);
    return addDays(base, 1);
  }

  const result = new Date(year, month - 1, day, hours, minutes, seconds, ms);
  if (
    result.getFullYear() !== year ||
    result.getMonth() !== month - 1 ||
    result.getDate() !== day ||
    result.getHours() !== hours ||
    result.getMinutes() !== minutes ||
    result.getSeconds() !== seconds
  ) {
    throw new Error(`Local datetime out of range: "${dtStr}"`);
  }
  return result;
}

/**
 * Return a new Date shifted by `days` calendar days in local time (preserving time-of-day across DST).
 */
export function addDays(date: Date | string, days: number): Date {
  const d = toDate(date);
  return new Date(
    d.getFullYear(),
    d.getMonth(),
    d.getDate() + days,
    d.getHours(),
    d.getMinutes(),
    d.getSeconds(),
    d.getMilliseconds()
  );
}

/**
 * Return a new Date shifted by `minutes` minutes.
 */
export function addMinutes(date: Date | string, minutes: number): Date {
  const d = toDate(date);
  return new Date(d.getTime() + minutes * MS_PER_MINUTE);
}

/**
 * Signed calendar day difference from `from` to `to` (i.e. `to - from` in calendar days).
 * Positive when `to` is after `from`, 0 on the same local calendar day, negative when `to` is earlier.
 * Uses UTC midnight of local Y/M/D components so DST transitions never cause off-by-one errors.
 */
export function diffDays(from: Date | string, to: Date | string): number {
  const dFrom = toDate(from);
  const dTo = toDate(to);
  const utcFrom = Date.UTC(dFrom.getFullYear(), dFrom.getMonth(), dFrom.getDate());
  const utcTo = Date.UTC(dTo.getFullYear(), dTo.getMonth(), dTo.getDate());
  return Math.round((utcTo - utcFrom) / MS_PER_DAY);
}

/**
 * Return ISO DayOfWeek (1 = Monday .. 7 = Sunday) for a local Date or date string.
 */
export function getDayOfWeek(date: Date | string): DayOfWeek {
  const d = toDate(date);
  const jsDay = d.getDay(); // 0 = Sun, 1 = Mon .. 6 = Sat
  return (jsDay === 0 ? 7 : jsDay) as DayOfWeek;
}

/**
 * Return Monday 00:00:00 (local) of the week containing `date`.
 */
export function getWeekMonday(date: Date | string): Date {
  const d = toDate(date);
  const dow = getDayOfWeek(d);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - (dow - 1), 0, 0, 0, 0);
}

/**
 * Compute 1-indexed semester week number for `date` given `termStartDate` (Monday of Week 1).
 * Dates prior to `termStartDate` return <= 0.
 */
export function getWeekNumberForDate(
  date: Date | string,
  termStartDate: Date | string
): number {
  const days = diffDays(termStartDate, date);
  return Math.floor(days / 7) + 1;
}

/**
 * Compute the local Date (00:00:00) for a given 1-indexed `week` and `dayOfWeek` (1..7),
 * anchored to `termStartDate` (Monday of Week 1).
 */
export function getDateForWeekAndDay(
  termStartDate: Date | string,
  week: number,
  dayOfWeek: DayOfWeek
): Date {
  const start =
    typeof termStartDate === 'string'
      ? parseLocalDate(termStartDate)
      : new Date(
          termStartDate.getFullYear(),
          termStartDate.getMonth(),
          termStartDate.getDate(),
          0,
          0,
          0,
          0
        );
  const offsetDays = (week - 1) * 7 + (dayOfWeek - 1);
  return addDays(start, offsetDays);
}

/**
 * Convert 'HH:mm' (including '24:00') to minutes since midnight [0, 1440].
 */
export function timeStrToMinutes(timeStr: string): number {
  const trimmed = timeStr.trim();
  const match = /^(\d{1,2}):(\d{2})$/.exec(trimmed);
  if (!match) {
    throw new Error(`Invalid time string (expected HH:mm): "${timeStr}"`);
  }
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours === 24 && minutes === 0) {
    return 1440;
  }
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
    throw new Error(`Time string out of range: "${timeStr}"`);
  }
  return hours * 60 + minutes;
}

/**
 * Convert minutes since midnight [0, 1440] to 'HH:mm' (1440 -> '24:00').
 */
export function minutesToTimeStr(minutes: number): string {
  const rounded = Math.round(minutes);
  if (rounded < 0 || rounded > 1440) {
    throw new Error(`Minutes out of range [0, 1440]: ${minutes}`);
  }
  const h = Math.floor(rounded / 60);
  const m = rounded % 60;
  return `${pad2(h)}:${pad2(m)}`;
}

/**
 * Combine a local Date (or 'YYYY-MM-DD') and an 'HH:mm' string into a local Date.
 * Supports '24:00' as next day's 00:00:00.
 */
export function combineDateAndTime(date: Date | string, timeStr: string): Date {
  const d = typeof date === 'string' ? parseLocalDate(date) : date;
  const totalMinutes = timeStrToMinutes(timeStr);
  if (totalMinutes === 1440) {
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0);
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), hours, minutes, 0, 0);
}

/**
 * Return duration in minutes from `start` to `end` (can be fractional or negative).
 */
export function minutesBetween(start: Date | string, end: Date | string): number {
  return (toDate(end).getTime() - toDate(start).getTime()) / MS_PER_MINUTE;
}

/**
 * Check whether two values fall on the same local calendar day.
 */
export function isSameLocalDate(a: Date | string, b: Date | string): boolean {
  const da = toDate(a);
  const db = toDate(b);
  return (
    da.getFullYear() === db.getFullYear() &&
    da.getMonth() === db.getMonth() &&
    da.getDate() === db.getDate()
  );
}

function toComparableNumber(value: Date | string | number): number {
  if (typeof value === 'number') {
    return value;
  }
  return toDate(value).getTime();
}

/**
 * Half-open interval overlap check: [startA, endA) overlaps [startB, endB).
 * Touching endpoints (e.g. endA === startB) do NOT overlap.
 * Accepts Date, local ISO datetime string, or numeric values (epoch ms or minutes-of-day).
 */
export function overlaps(
  startA: Date | string | number,
  endA: Date | string | number,
  startB: Date | string | number,
  endB: Date | string | number
): boolean {
  const aStart = toComparableNumber(startA);
  const aEnd = toComparableNumber(endA);
  const bStart = toComparableNumber(startB);
  const bEnd = toComparableNumber(endB);
  return aStart < bEnd && bStart < aEnd;
}
