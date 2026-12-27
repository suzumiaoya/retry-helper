/**
 * WakeUp ICS (RFC 5545) timetable parser (FR-104, Section 9.1, Q11, AC-02).
 * Pure TypeScript — zero DOM, zero network.
 */

import {
  addDays,
  combineDateAndTime,
  formatLocalDate,
  formatLocalDateTime,
  getDayOfWeek,
  getWeekMonday,
  getWeekNumberForDate,
  parseLocalDate,
  timeStrToMinutes,
} from '../dateUtils';
import type {
  CourseSlotDraft,
  DayOfWeek,
  FixedEventType,
  ParsedFixedEventDraft,
  ParseResult,
  PeriodItem,
  UnparsedItem,
} from '../types';

const MIN_WEEK = 1;
const MAX_WEEK = 30;
const SNAP_TOLERANCE_MINUTES = 10;
const MAX_RRULE_OCCURRENCES = 80;

const TZID_ALIASES: Record<string, string> = {
  'China Standard Time': 'Asia/Shanghai',
  'Taipei Standard Time': 'Asia/Taipei',
  'UTC+8': 'Asia/Shanghai',
  'GMT+8': 'Asia/Shanghai',
  'GMT+08:00': 'Asia/Shanghai',
  CST: 'Asia/Shanghai',
  UTC: 'UTC',
  GMT: 'UTC',
};

const ICS_DAY_TO_ISO: Record<string, DayOfWeek> = {
  MO: 1,
  TU: 2,
  WE: 3,
  TH: 4,
  FR: 5,
  SA: 6,
  SU: 7,
};

interface IcsProp {
  name: string;
  params: Record<string, string>;
  value: string;
}

interface RawVEvent {
  index: number;
  startLine: number;
  props: IcsProp[];
}

interface ParsedIcsDateTime {
  date: Date;
  isAllDay: boolean;
}

function unescapeIcsText(value: string): string {
  return value
    .replace(/\\n/gi, '\n')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\')
    .trim();
}

/**
 * Unfold RFC 5545 folded lines (`\r?\n[ \t]`) while tracking original 1-indexed line numbers.
 */
function unfoldIcsLines(text: string): Array<{ line: number; text: string }> {
  const cleaned = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rawLines = cleaned.split(/\r\n|\n|\r/);
  const unfolded: Array<{ line: number; text: string }> = [];

  for (let i = 0; i < rawLines.length; i++) {
    const rawLine = rawLines[i];
    if (/^[ \t]/.test(rawLine) && unfolded.length > 0) {
      unfolded[unfolded.length - 1].text += rawLine.slice(1);
    } else {
      unfolded.push({ line: i + 1, text: rawLine });
    }
  }

  return unfolded;
}

/** Parse a single RFC 5545 property line (`NAME;PARAM=VAL:VALUE`). */
function parseIcsPropertyLine(line: string): IcsProp | null {
  let inQuotes = false;
  let colonIdx = -1;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === ':' && !inQuotes) {
      colonIdx = i;
      break;
    }
  }

  if (colonIdx <= 0) return null;

  const left = line.slice(0, colonIdx);
  const value = line.slice(colonIdx + 1);

  // Split left by ';' outside quotes
  const parts: string[] = [];
  let current = '';
  inQuotes = false;
  for (let i = 0; i < left.length; i++) {
    const ch = left[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === ';' && !inQuotes) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current);

  const name = parts[0].trim().toUpperCase();
  const params: Record<string, string> = {};

  for (let i = 1; i < parts.length; i++) {
    const eqIdx = parts[i].indexOf('=');
    if (eqIdx > 0) {
      const pKey = parts[i].slice(0, eqIdx).trim().toUpperCase();
      const pVal = parts[i]
        .slice(eqIdx + 1)
        .trim()
        .replace(/^"(.*)"$/, '$1');
      params[pKey] = pVal;
    }
  }

  return { name, params, value };
}

/** Extract all VEVENT blocks, completely ignoring nested VALARM blocks. */
function extractVEvents(
  lines: Array<{ line: number; text: string }>
): RawVEvent[] {
  const events: RawVEvent[] = [];
  let current: RawVEvent | null = null;
  let alarmDepth = 0;

  for (const item of lines) {
    const trimmed = item.text.trim();
    if (!trimmed) continue;

    const upper = trimmed.toUpperCase();
    if (upper === 'BEGIN:VEVENT') {
      current = {
        index: events.length + 1,
        startLine: item.line,
        props: [],
      };
      alarmDepth = 0;
      continue;
    }

    if (upper === 'END:VEVENT') {
      if (current) {
        events.push(current);
        current = null;
      }
      alarmDepth = 0;
      continue;
    }

    if (!current) continue;

    if (upper === 'BEGIN:VALARM') {
      alarmDepth++;
      continue;
    }
    if (upper === 'END:VALARM') {
      alarmDepth = Math.max(0, alarmDepth - 1);
      continue;
    }
    if (alarmDepth > 0) {
      continue;
    }

    const prop = parseIcsPropertyLine(item.text);
    if (prop) {
      current.props.push(prop);
    }
  }

  return events;
}

/** Compute timezone offset in ms (tzWallAsUtc - actualUtc) for an IANA timezone at a UTC instant. */
function getIanaTimeZoneOffsetMs(utcDate: Date, timeZone: string): number {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = dtf.formatToParts(utcDate);
  const map: Record<string, number> = {};
  for (const p of parts) {
    if (p.type !== 'literal') {
      map[p.type] = Number(p.value);
    }
  }
  const hour = map.hour === 24 ? 0 : map.hour;
  const tzWallAsUtc = Date.UTC(
    map.year,
    map.month - 1,
    map.day,
    hour,
    map.minute,
    map.second
  );
  return tzWallAsUtc - utcDate.getTime();
}

function resolveIanaTimeZone(rawTzid: string): string | null {
  const cleaned = rawTzid.replace(/^\/+/, '').trim();
  const candidate = TZID_ALIASES[cleaned] ?? cleaned;
  try {
    // Validate with Intl
    new Intl.DateTimeFormat('en-US', { timeZone: candidate });
    return candidate;
  } catch {
    return null;
  }
}

/** Convert a wall-clock timestamp in `tzid` to a local JS Date representing the exact same instant. */
function zonedWallClockToLocalDate(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  rawTzid: string
): Date {
  const iana = resolveIanaTimeZone(rawTzid);
  if (!iana) {
    // Fallback to local wall-clock time if TZID is unrecognized
    return new Date(year, month - 1, day, hour, minute, second, 0);
  }
  const guessUtcMs = Date.UTC(year, month - 1, day, hour, minute, second);
  const offset1 = getIanaTimeZoneOffsetMs(new Date(guessUtcMs), iana);
  let actualUtcMs = guessUtcMs - offset1;
  const offset2 = getIanaTimeZoneOffsetMs(new Date(actualUtcMs), iana);
  if (offset2 !== offset1) {
    actualUtcMs = guessUtcMs - offset2;
  }
  return new Date(actualUtcMs);
}

/**
 * Parse an ICS date or datetime value (with optional VALUE=DATE or TZID parameter).
 */
function parseIcsDateTime(
  value: string,
  params: Record<string, string> = {}
): ParsedIcsDateTime | null {
  const trimmed = value.trim();
  if (!trimmed) return null;

  // All-day date: YYYYMMDD
  const dateOnlyMatch = /^(\d{4})(\d{2})(\d{2})$/.exec(trimmed);
  if (dateOnlyMatch || params.VALUE?.toUpperCase() === 'DATE') {
    const m = /^(\d{4})(\d{2})(\d{2})/.exec(trimmed);
    if (!m) return null;
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    return {
      date: new Date(year, month - 1, day, 0, 0, 0, 0),
      isAllDay: true,
    };
  }

  // Timed event: YYYYMMDDTHHMMSS(Z?)
  const dtMatch = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(Z)?$/i.exec(
    trimmed
  );
  if (!dtMatch) return null;

  const year = Number(dtMatch[1]);
  const month = Number(dtMatch[2]);
  const day = Number(dtMatch[3]);
  const hour = Number(dtMatch[4]);
  const minute = Number(dtMatch[5]);
  const second = dtMatch[6] ? Number(dtMatch[6]) : 0;
  const isUtc = Boolean(dtMatch[7]);

  if (isUtc) {
    return {
      date: new Date(Date.UTC(year, month - 1, day, hour, minute, second)),
      isAllDay: false,
    };
  }

  if (params.TZID) {
    return {
      date: zonedWallClockToLocalDate(
        year,
        month,
        day,
        hour,
        minute,
        second,
        params.TZID
      ),
      isAllDay: false,
    };
  }

  // Floating local time
  return {
    date: new Date(year, month - 1, day, hour, minute, second, 0),
    isAllDay: false,
  };
}

interface ParsedRRule {
  freq: string;
  interval: number;
  count?: number;
  until?: Date;
  untilIsDateOnly?: boolean;
  byDay?: DayOfWeek[];
}

function parseRRule(raw: string): ParsedRRule | null {
  const parts = raw
    .trim()
    .split(';')
    .filter((p) => p.includes('='));
  const map: Record<string, string> = {};
  for (const p of parts) {
    const [k, v] = p.split('=');
    if (k && v) {
      map[k.trim().toUpperCase()] = v.trim().toUpperCase();
    }
  }

  if (!map.FREQ) return null;

  const interval = map.INTERVAL ? Math.max(1, Number(map.INTERVAL) || 1) : 1;
  const count = map.COUNT ? Number(map.COUNT) : undefined;

  let until: Date | undefined;
  let untilIsDateOnly = false;
  if (map.UNTIL) {
    const parsedUntil = parseIcsDateTime(map.UNTIL);
    if (parsedUntil) {
      until = parsedUntil.date;
      untilIsDateOnly = parsedUntil.isAllDay;
      if (untilIsDateOnly) {
        until = new Date(
          until.getFullYear(),
          until.getMonth(),
          until.getDate(),
          23,
          59,
          59,
          999
        );
      }
    }
  }

  let byDay: DayOfWeek[] | undefined;
  if (map.BYDAY) {
    const days: DayOfWeek[] = [];
    for (const token of map.BYDAY.split(',')) {
      const code = token.trim().slice(-2);
      const dow = ICS_DAY_TO_ISO[code];
      if (dow && !days.includes(dow)) {
        days.push(dow);
      }
    }
    if (days.length > 0) {
      days.sort((a, b) => a - b);
      byDay = days;
    }
  }

  return {
    freq: map.FREQ,
    interval,
    count: count && Number.isFinite(count) && count > 0 ? count : undefined,
    until,
    untilIsDateOnly,
    byDay,
  };
}

function expandRRuleOccurrences(
  dtStart: Date,
  rrule: ParsedRRule,
  exdates: ParsedIcsDateTime[],
  termStartDate: Date
): Date[] {
  const startTimeStr = `${String(dtStart.getHours()).padStart(2, '0')}:${String(
    dtStart.getMinutes()
  ).padStart(2, '0')}`;
  const startSeconds = dtStart.getSeconds();

  const makeSameWallClock = (dayDate: Date): Date => {
    const d = combineDateAndTime(dayDate, startTimeStr);
    d.setSeconds(startSeconds, 0);
    return d;
  };

  // Fallback horizon if neither COUNT nor UNTIL is provided
  const defaultUntil = addDays(termStartDate, MAX_WEEK * 7);
  const hardUntil = rrule.until ?? defaultUntil;
  const maxCount = rrule.count ?? MAX_RRULE_OCCURRENCES;

  const rawOccurrences: Date[] = [];

  if (rrule.freq === 'WEEKLY') {
    const targetDays = rrule.byDay ?? [getDayOfWeek(dtStart)];
    const startMonday = getWeekMonday(dtStart);

    for (let weekStep = 0; weekStep < MAX_RRULE_OCCURRENCES; weekStep++) {
      const weekMonday = addDays(startMonday, weekStep * rrule.interval * 7);
      let passedUntil = false;

      for (const dow of targetDays) {
        const occDay = addDays(weekMonday, dow - 1);
        const occ = makeSameWallClock(occDay);

        if (occ.getTime() < dtStart.getTime()) {
          continue;
        }
        if (rrule.until && occ.getTime() > rrule.until.getTime()) {
          passedUntil = true;
          break;
        }
        if (!rrule.count && occ.getTime() > hardUntil.getTime()) {
          passedUntil = true;
          break;
        }

        rawOccurrences.push(occ);
        if (rawOccurrences.length >= maxCount) {
          passedUntil = true;
          break;
        }
      }

      if (passedUntil || rawOccurrences.length >= maxCount) {
        break;
      }
    }
  } else if (rrule.freq === 'DAILY') {
    for (let step = 0; step < MAX_RRULE_OCCURRENCES; step++) {
      const occ = makeSameWallClock(addDays(dtStart, step * rrule.interval));
      if (rrule.until && occ.getTime() > rrule.until.getTime()) break;
      if (!rrule.count && occ.getTime() > hardUntil.getTime()) break;
      rawOccurrences.push(occ);
      if (rawOccurrences.length >= maxCount) break;
    }
  } else {
    rawOccurrences.push(dtStart);
  }

  // Filter EXDATE exclusions
  if (exdates.length === 0) {
    return rawOccurrences;
  }

  return rawOccurrences.filter((occ) => {
    const occDateStr = formatLocalDate(occ);
    const occTimeMs = occ.getTime();
    return !exdates.some((ex) => {
      if (ex.isAllDay) {
        return formatLocalDate(ex.date) === occDateStr;
      }
      // Match exact timestamp or same local calendar date + HH:mm
      return (
        Math.abs(ex.date.getTime() - occTimeMs) < 60_000 ||
        (formatLocalDate(ex.date) === occDateStr &&
          ex.date.getHours() === occ.getHours() &&
          ex.date.getMinutes() === occ.getMinutes())
      );
    });
  });
}

function snapToPeriodStart(
  minutesOfDay: number,
  periods: PeriodItem[]
): { period: PeriodItem; diff: number } | null {
  let best: { period: PeriodItem; diff: number } | null = null;
  for (const p of periods) {
    const diff = Math.abs(minutesOfDay - timeStrToMinutes(p.startTime));
    if (diff <= SNAP_TOLERANCE_MINUTES && (!best || diff < best.diff)) {
      best = { period: p, diff };
    }
  }
  return best;
}

function snapToPeriodEnd(
  minutesOfDay: number,
  periods: PeriodItem[]
): { period: PeriodItem; diff: number } | null {
  let best: { period: PeriodItem; diff: number } | null = null;
  for (const p of periods) {
    const diff = Math.abs(minutesOfDay - timeStrToMinutes(p.endTime));
    if (diff <= SNAP_TOLERANCE_MINUTES && (!best || diff < best.diff)) {
      best = { period: p, diff };
    }
  }
  return best;
}

function extractTeacherFromDescription(description: string): string {
  if (!description) return '';
  const match = /(?:任课教师|教师|老师)\s*[:：]\s*([^\n\r,;]+)/.exec(description);
  if (!match) return '';
  const candidate = match[1].trim();
  return candidate === '无' ? '' : candidate;
}

interface WakeUpDescriptionMeta {
  startPeriod: number;
  endPeriod: number;
  location?: string;
  teacher?: string;
}

/**
 * Parse WakeUp's structured DESCRIPTION format, e.g.:
 *   `第3 - 4节\n工学馆231(学校本部)\n方淼`
 * or `第4节\n教三-201\n张明`
 * Also tolerates leading/other lines containing `第X - Y节`.
 */
function parseWakeUpDescription(
  description: string
): WakeUpDescriptionMeta | null {
  if (!description) return null;
  const lines = description
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length === 0) return null;

  let periodLineIdx = -1;
  let startPeriod = 0;
  let endPeriod = 0;

  for (let i = 0; i < lines.length; i++) {
    const rangeMatch = /第\s*(\d+)\s*[-–—~～至到]\s*(\d+)\s*节/.exec(lines[i]);
    if (rangeMatch) {
      startPeriod = Number(rangeMatch[1]);
      endPeriod = Number(rangeMatch[2]);
      periodLineIdx = i;
      break;
    }
    const singleMatch = /第\s*(\d+)\s*节/.exec(lines[i]);
    if (singleMatch) {
      startPeriod = Number(singleMatch[1]);
      endPeriod = startPeriod;
      periodLineIdx = i;
      break;
    }
  }

  if (
    periodLineIdx === -1 ||
    startPeriod < 1 ||
    endPeriod < startPeriod ||
    endPeriod > 20
  ) {
    return null;
  }

  // Standard WakeUp 3-line layout: line 0 = 第X - Y节, line 1 = location, line 2 = teacher
  let location: string | undefined;
  let teacher: string | undefined;
  if (periodLineIdx === 0) {
    const locLine = lines[1];
    if (
      locLine &&
      locLine !== '无' &&
      !/^(?:任课教师|教师|老师)\s*[:：]/.test(locLine)
    ) {
      location = locLine;
    }
    const teacherLine = lines[2];
    if (
      teacherLine &&
      teacherLine !== '无' &&
      !/^(?:任课教师|教师|老师)\s*[:：]/.test(teacherLine)
    ) {
      teacher = teacherLine;
    }
  }

  return { startPeriod, endPeriod, location, teacher };
}

function inferFixedEventType(title: string): FixedEventType {
  if (/考试|期末|期中|测验|答辩/.test(title)) {
    return 'exam';
  }
  if (/补课/.test(title)) {
    return 'makeup';
  }
  if (/调课/.test(title)) {
    return 'reschedule';
  }
  return 'personal';
}

function formatClock(date: Date): string {
  return `${String(date.getHours()).padStart(2, '0')}:${String(
    date.getMinutes()
  ).padStart(2, '0')}`;
}

/**
 * Parse a WakeUp / standard ICS calendar string into CourseSlotDraft[], FixedEventDraft[], and UnparsedItem[].
 *
 * - Unfolds RFC 5545 folded lines
 * - Ignores VALARM sub-blocks
 * - Converts UTC (Z) and TZID timestamps to local wall-clock time
 * - Expands RRULE (WEEKLY/DAILY, INTERVAL, COUNT, UNTIL, BYDAY) & applies EXDATE exclusions
 * - All-day events go into `fixedEvents`
 * - Missing DTEND defaults to 1 period AND records a confirmation entry in `unparsed`
 * - Maps dates to week number via `getWeekNumberForDate`; cross-term (<1 or >30) -> `unparsed`
 * - Snaps clock times to `periods` within ±10 min; outside tolerance -> `unparsed`
 * - Merges repeated weekly instances of the same course/day/period/location into a single draft with sorted `weeks[]`
 */
export function parseWakeUpIcs(
  text: string,
  termStartDate: Date | string,
  periods: PeriodItem[]
): ParseResult {
  const slots: CourseSlotDraft[] = [];
  const unparsed: UnparsedItem[] = [];
  const fixedEvents: ParsedFixedEventDraft[] = [];

  if (!text || !text.trim()) {
    return { slots, unparsed, fixedEvents };
  }

  const normalizedTermStart =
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

  const lines = unfoldIcsLines(text);
  const events = extractVEvents(lines);

  interface SlotGroup {
    courseName: string;
    dayOfWeek: DayOfWeek;
    startPeriod: number;
    endPeriod: number;
    teacher: string;
    location: string;
    weeks: Set<number>;
    notes: Set<string>;
    needsReview: boolean;
    sourceLine: number;
  }

  const slotGroups = new Map<string, SlotGroup>();

  for (const ev of events) {
    const getFirst = (name: string) => ev.props.find((p) => p.name === name);
    const getAll = (name: string) => ev.props.filter((p) => p.name === name);

    const summaryProp = getFirst('SUMMARY');
    const dtStartProp = getFirst('DTSTART');
    const dtEndProp = getFirst('DTEND');
    const locationProp = getFirst('LOCATION');
    const descriptionProp = getFirst('DESCRIPTION');
    const rruleProp = getFirst('RRULE');
    const exdateProps = getAll('EXDATE');

    const summary = summaryProp ? unescapeIcsText(summaryProp.value) : '';
    const rawLocation = locationProp ? unescapeIcsText(locationProp.value) : '';
    const description = descriptionProp
      ? unescapeIcsText(descriptionProp.value)
      : '';
    const wakeUpMeta = parseWakeUpDescription(description);
    const location =
      wakeUpMeta?.location ?? (rawLocation === '无' ? '' : rawLocation);
    const teacher =
      extractTeacherFromDescription(description) || wakeUpMeta?.teacher || '';

    const rawDescForUnparsed = `${summary || '(无标题)'}${
      dtStartProp ? ` | DTSTART=${dtStartProp.value}` : ''
    }${dtEndProp ? ` | DTEND=${dtEndProp.value}` : ''}${
      location ? ` | 地点=${location}` : ''
    }`;

    if (!dtStartProp) {
      unparsed.push({
        line: ev.startLine,
        reason: '事件缺少 DTSTART 开始时间',
        raw: rawDescForUnparsed,
      });
      continue;
    }

    const parsedStart = parseIcsDateTime(dtStartProp.value, dtStartProp.params);
    if (!parsedStart) {
      unparsed.push({
        line: ev.startLine,
        reason: `无法解析 DTSTART 时间格式: "${dtStartProp.value}"`,
        raw: rawDescForUnparsed,
      });
      continue;
    }

    const parsedEnd = dtEndProp
      ? parseIcsDateTime(dtEndProp.value, dtEndProp.params)
      : null;
    if (dtEndProp && !parsedEnd) {
      unparsed.push({
        line: ev.startLine,
        reason: `无法解析 DTEND 时间格式: "${dtEndProp.value}"`,
        raw: rawDescForUnparsed,
      });
      continue;
    }

    // All-day event -> emit as ParsedFixedEventDraft
    if (parsedStart.isAllDay) {
      const startDateStr = formatLocalDate(parsedStart.date);
      let endDate = parsedStart.date;
      if (parsedEnd) {
        // RFC 5545 all-day DTEND is exclusive (next day); clamp to at least startDate
        const inclusiveEnd = addDays(parsedEnd.date, -1);
        endDate =
          inclusiveEnd.getTime() >= parsedStart.date.getTime()
            ? inclusiveEnd
            : parsedStart.date;
      }
      const endDateStr = formatLocalDate(endDate);
      fixedEvents.push({
        id: `ics-fixed-L${ev.startLine}-${fixedEvents.length + 1}`,
        title: summary || '全天事件',
        type: inferFixedEventType(summary),
        startTime: `${startDateStr}T00:00:00`,
        endTime: `${endDateStr}T23:59:59`,
        allDay: true,
        location: location || undefined,
      });
      continue;
    }

    if (!summary) {
      unparsed.push({
        line: ev.startLine,
        reason: '课程事件缺少 SUMMARY 课程名称',
        raw: rawDescForUnparsed,
      });
      continue;
    }

    // Collect EXDATE entries
    const exdates: ParsedIcsDateTime[] = [];
    for (const exProp of exdateProps) {
      for (const token of exProp.value.split(',')) {
        const parsedEx = parseIcsDateTime(token, exProp.params);
        if (parsedEx) {
          exdates.push(parsedEx);
        }
      }
    }

    // Expand occurrences via RRULE if present
    let occurrences: Date[];
    if (rruleProp) {
      const rrule = parseRRule(rruleProp.value);
      if (rrule) {
        occurrences = expandRRuleOccurrences(
          parsedStart.date,
          rrule,
          exdates,
          normalizedTermStart
        );
      } else {
        occurrences = [parsedStart.date];
      }
    } else {
      occurrences = [parsedStart.date];
    }

    // Duration from DTSTART -> DTEND
    const missingDtEnd = !parsedEnd;
    const durationMs = parsedEnd
      ? parsedEnd.date.getTime() - parsedStart.date.getTime()
      : 0;

    if (!missingDtEnd && durationMs <= 0) {
      unparsed.push({
        line: ev.startLine,
        reason: '结束时间早于或等于开始时间',
        raw: rawDescForUnparsed,
      });
      continue;
    }

    // Determine startPeriod/endPeriod:
    // Prefer explicit WakeUp DESCRIPTION period info (handles custom school bell times cleanly);
    // otherwise snap clock times to the configured PeriodTable within ±10 minutes.
    let startPeriodNum: number;
    let endPeriodNum: number;
    let maxSnapDiff = 0;

    if (wakeUpMeta && !missingDtEnd) {
      startPeriodNum = wakeUpMeta.startPeriod;
      endPeriodNum = wakeUpMeta.endPeriod;
    } else {
      const startClockMins =
        parsedStart.date.getHours() * 60 + parsedStart.date.getMinutes();
      const startSnap = snapToPeriodStart(startClockMins, periods);
      if (!startSnap) {
        if (wakeUpMeta) {
          startPeriodNum = wakeUpMeta.startPeriod;
          endPeriodNum = missingDtEnd
            ? wakeUpMeta.startPeriod
            : wakeUpMeta.endPeriod;
        } else {
          unparsed.push({
            line: ev.startLine,
            reason: `开始时间 ${formatClock(parsedStart.date)} 与节次表误差超过 ±${SNAP_TOLERANCE_MINUTES} 分钟`,
            raw: rawDescForUnparsed,
          });
          continue;
        }
      } else {
        startPeriodNum = startSnap.period.period;
        maxSnapDiff = Math.max(maxSnapDiff, startSnap.diff);

        if (missingDtEnd) {
          endPeriodNum = startSnap.period.period;
        } else {
          const sampleEnd = new Date(parsedStart.date.getTime() + durationMs);
          if (formatLocalDate(sampleEnd) !== formatLocalDate(parsedStart.date)) {
            unparsed.push({
              line: ev.startLine,
              reason: '事件跨天，无法映射为单日节次',
              raw: rawDescForUnparsed,
            });
            continue;
          }
          const endClockMins =
            sampleEnd.getHours() * 60 + sampleEnd.getMinutes();
          const endSnap = snapToPeriodEnd(endClockMins, periods);
          if (!endSnap) {
            unparsed.push({
              line: ev.startLine,
              reason: `结束时间 ${formatClock(sampleEnd)} 与节次表误差超过 ±${SNAP_TOLERANCE_MINUTES} 分钟`,
              raw: rawDescForUnparsed,
            });
            continue;
          }
          if (endSnap.period.period < startSnap.period.period) {
            unparsed.push({
              line: ev.startLine,
              reason: `匹配到的结束节次(${endSnap.period.period})早于开始节次(${startSnap.period.period})`,
              raw: rawDescForUnparsed,
            });
            continue;
          }
          endPeriodNum = endSnap.period.period;
          maxSnapDiff = Math.max(maxSnapDiff, endSnap.diff);
        }
      }
    }

    if (missingDtEnd) {
      unparsed.push({
        line: ev.startLine,
        reason: '缺少结束时间(DTEND)，已默认按 1 节处理，请在待确认清单核对',
        raw: rawDescForUnparsed,
      });
    }

    // Map each occurrence to week number & dayOfWeek
    const outOfRangeDates: Array<{ dateStr: string; week: number }> = [];

    for (const occ of occurrences) {
      const week = getWeekNumberForDate(occ, normalizedTermStart);
      if (week < MIN_WEEK || week > MAX_WEEK) {
        outOfRangeDates.push({ dateStr: formatLocalDate(occ), week });
        continue;
      }

      const dayOfWeek = getDayOfWeek(occ);
      const groupKey = [
        summary,
        dayOfWeek,
        startPeriodNum,
        endPeriodNum,
        location,
        teacher,
      ].join('||');

      let group = slotGroups.get(groupKey);
      if (!group) {
        group = {
          courseName: summary,
          dayOfWeek,
          startPeriod: startPeriodNum,
          endPeriod: endPeriodNum,
          teacher,
          location,
          weeks: new Set<number>(),
          notes: new Set<string>(),
          needsReview: false,
          sourceLine: ev.startLine,
        };
        slotGroups.set(groupKey, group);
      }

      group.weeks.add(week);

      if (missingDtEnd) {
        group.needsReview = true;
        group.notes.add('缺少 DTEND，已默认按 1 节处理');
      }
      if (maxSnapDiff > 0) {
        group.notes.add(
          `时间已按 ±${maxSnapDiff} 分钟吸附至第 ${startPeriodNum}-${endPeriodNum} 节`
        );
      }
    }

    if (outOfRangeDates.length > 0) {
      const preview = outOfRangeDates
        .slice(0, 3)
        .map((x) => `${x.dateStr}(第${x.week}周)`)
        .join('、');
      const suffix =
        outOfRangeDates.length > 3 ? ` 等 ${outOfRangeDates.length} 次` : '';
      unparsed.push({
        line: ev.startLine,
        reason: `跨学期或超出第 ${MIN_WEEK}-${MAX_WEEK} 周范围：${preview}${suffix}`,
        raw: `${summary} | 日期=${outOfRangeDates[0].dateStr} | 原始DTSTART=${dtStartProp.value}${
          location ? ` | 地点=${location}` : ''
        }`,
      });
    }
  }

  let idx = 1;
  for (const group of slotGroups.values()) {
    const noteText =
      group.notes.size > 0 ? Array.from(group.notes).join('；') : undefined;
    slots.push({
      id: `ics-slot-${idx++}`,
      courseName: group.courseName,
      dayOfWeek: group.dayOfWeek,
      startPeriod: group.startPeriod,
      endPeriod: group.endPeriod,
      weeks: Array.from(group.weeks).sort((a, b) => a - b),
      teacher: group.teacher,
      location: group.location,
      note: noteText,
      needsReview: group.needsReview || undefined,
      sourceLine: group.sourceLine,
    });
  }

  // Sort merged slots deterministically by day, startPeriod, courseName
  slots.sort(
    (a, b) =>
      a.dayOfWeek - b.dayOfWeek ||
      a.startPeriod - b.startPeriod ||
      a.courseName.localeCompare(b.courseName, 'zh-CN')
  );

  // FormatLocalDateTime is imported for consistent helper availability
  void formatLocalDateTime;

  return { slots, unparsed, fixedEvents };
}

/**
 * Realistic WakeUp ICS sample anchored to DEFAULT_SETTINGS.termStartDate (2026-09-07, Monday of Week 1).
 * Includes:
 * - Weekly & bi-weekly RRULE courses with VALARM blocks
 * - Multi-period classes
 * - 1 all-day event (FixedEvent)
 * - 1 cross-term event (before termStartDate) for AC-02 verification/demo
 */
export const SAMPLE_WAKEUP_ICS = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//WakeUp Schedule//CN',
  'CALSCALE:GREGORIAN',
  'BEGIN:VEVENT',
  'UID:wakeup-ds-mon@smart-schedule',
  'SUMMARY:数据结构',
  'DTSTART:20260907T080000',
  'DTEND:20260907T094000',
  'LOCATION:教三-201',
  'DESCRIPTION:任课教师：张明\\n1-16周 第1-2节',
  'RRULE:FREQ=WEEKLY;COUNT=16',
  'BEGIN:VALARM',
  'ACTION:DISPLAY',
  'DESCRIPTION:上课提醒',
  'TRIGGER:-PT15M',
  'END:VALARM',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:wakeup-co-thu@smart-schedule',
  'SUMMARY:计算机组成原理',
  'DTSTART:20260910T140000',
  'DTEND:20260910T154000',
  'LOCATION:信工楼-402',
  'DESCRIPTION:老师：李华',
  'RRULE:FREQ=WEEKLY;COUNT=16',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:wakeup-os-odd@smart-schedule',
  'SUMMARY:操作系统',
  'DTSTART:20260907T140000',
  'DTEND:20260907T154000',
  'LOCATION:教二-105',
  'DESCRIPTION:教师：王磊\\n单周实验课',
  'RRULE:FREQ=WEEKLY;INTERVAL=2;COUNT=8',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:wakeup-se-wed@smart-schedule',
  'SUMMARY:软件工程',
  'DTSTART:20260909T140000',
  'DTEND:20260909T154000',
  'LOCATION:软件楼-208',
  'DESCRIPTION:老师：陈刚',
  'RRULE:FREQ=WEEKLY;COUNT=16',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:wakeup-allday-orient@smart-schedule',
  'SUMMARY:全校体测日',
  'DTSTART;VALUE=DATE:20260919',
  'DTEND;VALUE=DATE:20260920',
  'LOCATION:西区体育场',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:wakeup-cross-term@smart-schedule',
  'SUMMARY:暑期小学期实训答辩',
  'DTSTART:20260820T080000',
  'DTEND:20260820T094000',
  'LOCATION:实验中心-101',
  'DESCRIPTION:跨学期事件（早于开学日期）',
  'END:VEVENT',
  'END:VCALENDAR',
].join('\r\n');
