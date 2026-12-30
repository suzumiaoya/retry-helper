/**
 * Independent deterministic hard-constraint validator (FR-304, NFR-6, Q1/Q2/Q7/Q8).
 * Pure functions — zero DOM, zero network, zero mutation.
 */

import {
  addDays,
  diffDays,
  formatLocalDate,
  getDayOfWeek,
  getWeekNumberForDate,
  isSameLocalDate,
  minutesBetween,
  overlaps,
  parseLocalDateTime,
  timeStrToMinutes,
} from '../dateUtils';
import type {
  Block,
  Constraints,
  Course,
  CourseSlot,
  FixedEvent,
  Settings,
  Task,
  UnavailableSlot,
  ValidationResult,
  ValidationViolation,
} from '../types';

export interface ExpandedCourseInterval {
  courseId: string;
  courseSlotId: string;
  title: string;
  start: Date;
  end: Date;
}

export interface ExpandedUnavailableInterval {
  id: string;
  label: string;
  start: Date;
  end: Date;
}

export interface ExpandedFixedEventInterval {
  id: string;
  title: string;
  start: Date;
  end: Date;
}

export interface ValidateScheduleParams {
  blocks: Block[];
  tasks: Task[];
  courses: Course[];
  courseSlots: CourseSlot[];
  fixedEvents: FixedEvent[];
  settings: Settings;
  constraints: Constraints;
  now?: Date;
  checkPastForDraftsOnly?: boolean;
}

export interface ValidateSingleBlockMoveParams {
  blockId: string;
  newStart: string;
  newEnd: string;
  blocks: Block[];
  tasks: Task[];
  courses: Course[];
  courseSlots: CourseSlot[];
  fixedEvents: FixedEvent[];
  settings: Settings;
  constraints: Constraints;
  now?: Date;
}

const EPSILON = 1e-6;
const DAY_START_PREF_MIN = 6 * 60; // 06:00 (Q8)
const FULL_DAY_MIN = 24 * 60; // 1440

function startOfLocalDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0);
}

function isExactNextMidnight(start: Date, end: Date): boolean {
  const nextMidnight = addDays(startOfLocalDay(start), 1);
  return end.getTime() === nextMidnight.getTime();
}

function getMinutesOfDay(d: Date): number {
  return d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60 + d.getMilliseconds() / 60_000;
}

/**
 * Q8: Effective daily schedulable minutes after deducting bufferRatio.
 */
export function getEffectiveMaxDailyMinutes(constraints: Constraints): number {
  const ratio = Math.min(1, Math.max(0, constraints.bufferRatio ?? 0));
  const raw = constraints.maxDailyMinutes * (1 - ratio);
  return Math.max(0, Math.floor(raw + 1e-9));
}

function dateAtMinutes(day: Date, totalMinutes: number): Date {
  if (totalMinutes === FULL_DAY_MIN) {
    return new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1, 0, 0, 0, 0);
  }
  return new Date(
    day.getFullYear(),
    day.getMonth(),
    day.getDate(),
    Math.floor(totalMinutes / 60),
    totalMinutes % 60,
    0,
    0
  );
}

function getIntervalLastDay(start: Date, end: Date): Date {
  const startDay = startOfLocalDay(start);
  const endDay = startOfLocalDay(end);
  if (end.getTime() === endDay.getTime() && endDay.getTime() > startDay.getTime()) {
    return addDays(endDay, -1);
  }
  return endDay;
}

function tryExtractLocalDatePrefix(dtStr: string): string | null {
  const len = dtStr.length;
  if (len < 10) return null;
  if (dtStr.charCodeAt(4) !== 45 || dtStr.charCodeAt(7) !== 45) return null;
  if (len > 10) {
    const sep = dtStr.charCodeAt(10);
    if (sep !== 84 && sep !== 32) return null; // 'T' or ' '
    const last = dtStr.charCodeAt(len - 1);
    if (last === 90 || last === 122) return null; // 'Z' or 'z'
    if (dtStr.indexOf('+', 10) !== -1 || dtStr.indexOf('-', 10) !== -1) return null;
  }
  return dtStr.slice(0, 10);
}

function bucketIntervalsByDate<T extends { start: Date; end: Date }>(
  intervals: T[],
  clipStartDay?: Date,
  clipEndDay?: Date
): Map<string, T[]> {
  const buckets = new Map<string, T[]>();
  const clipStartMs = clipStartDay ? clipStartDay.getTime() : -Infinity;
  const clipEndMs = clipEndDay ? clipEndDay.getTime() : Infinity;

  for (let i = 0; i < intervals.length; i++) {
    const item = intervals[i];
    let firstDay = startOfLocalDay(item.start);
    let lastDay = getIntervalLastDay(item.start, item.end);

    if (lastDay.getTime() < clipStartMs || firstDay.getTime() > clipEndMs) {
      continue;
    }
    if (clipStartDay && firstDay.getTime() < clipStartMs) {
      firstDay = clipStartDay;
    }
    if (clipEndDay && lastDay.getTime() > clipEndMs) {
      lastDay = clipEndDay;
    }

    const spanDays = diffDays(firstDay, lastDay);
    if (spanDays === 0) {
      const key = formatLocalDate(firstDay);
      const list = buckets.get(key);
      if (list) list.push(item);
      else buckets.set(key, [item]);
    } else {
      for (let offset = 0; offset <= spanDays; offset++) {
        const key = formatLocalDate(addDays(firstDay, offset));
        const list = buckets.get(key);
        if (list) list.push(item);
        else buckets.set(key, [item]);
      }
    }
  }
  return buckets;
}

function findFirstOverlapInBuckets<T extends { start: Date; end: Date }>(
  start: Date,
  end: Date,
  dateStr: string,
  sameDayOrExactMidnight: boolean,
  buckets: Map<string, T[]>
): T | null {
  if (sameDayOrExactMidnight) {
    const list = buckets.get(dateStr);
    if (!list) return null;
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      if (overlaps(start, end, item.start, item.end)) {
        return item;
      }
    }
    return null;
  }

  const firstDay = startOfLocalDay(start);
  const lastDay = getIntervalLastDay(start, end);
  const spanDays = diffDays(firstDay, lastDay);
  for (let offset = 0; offset <= spanDays; offset++) {
    const key = offset === 0 ? dateStr : formatLocalDate(addDays(firstDay, offset));
    const list = buckets.get(key);
    if (!list) continue;
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      if (overlaps(start, end, item.start, item.end)) {
        return item;
      }
    }
  }
  return null;
}

interface PrecomputedCourseSlot {
  courseId: string;
  courseSlotId: string;
  title: string;
  weekSet: Set<number>;
  startMin: number;
  endMin: number;
}

interface PrecomputedUnavailableSlot {
  id: string;
  label: string;
  startMin: number;
  endMin: number;
}

/**
 * Expand CourseSlot rules into concrete Date intervals across [startDate, endDate] (inclusive of both calendar days).
 */
export function expandCourseSlotsToIntervals(
  courseSlots: CourseSlot[],
  courses: Course[],
  settings: Settings,
  startDate: Date,
  endDate: Date
): ExpandedCourseInterval[] {
  const startDay = startOfLocalDay(startDate);
  const endDay = startOfLocalDay(endDate);
  if (endDay.getTime() < startDay.getTime() || courseSlots.length === 0) {
    return [];
  }

  const courseMap = new Map(courses.map((c) => [c.id, c]));
  const periodMap = new Map(settings.periods.map((p) => [p.period, p]));
  const periodStartCache = new Map<number, number>();
  const periodEndCache = new Map<number, number>();
  const slotsByDow: PrecomputedCourseSlot[][] = [[], [], [], [], [], [], [], []];

  for (const slot of courseSlots) {
    const startPeriod = periodMap.get(slot.startPeriod);
    const endPeriod = periodMap.get(slot.endPeriod);
    if (!startPeriod || !endPeriod) continue;

    let startMin = periodStartCache.get(slot.startPeriod);
    if (startMin === undefined) {
      startMin = timeStrToMinutes(startPeriod.startTime);
      periodStartCache.set(slot.startPeriod, startMin);
    }
    let endMin = periodEndCache.get(slot.endPeriod);
    if (endMin === undefined) {
      endMin = timeStrToMinutes(endPeriod.endTime);
      periodEndCache.set(slot.endPeriod, endMin);
    }
    if (endMin <= startMin) continue;

    const bucket = slotsByDow[slot.dayOfWeek];
    if (!bucket) continue;

    const course = courseMap.get(slot.courseId);
    bucket.push({
      courseId: slot.courseId,
      courseSlotId: slot.id,
      title: course ? course.name : slot.courseId,
      weekSet: new Set(slot.weeks),
      startMin,
      endMin,
    });
  }

  const termStartDate = parseLocalDateTime(settings.termStartDate);
  const result: ExpandedCourseInterval[] = [];
  const totalDays = diffDays(startDay, endDay);

  for (let offset = 0; offset <= totalDays; offset++) {
    const day = addDays(startDay, offset);
    const weekNum = getWeekNumberForDate(day, termStartDate);
    if (weekNum < 1) continue;
    const dow = getDayOfWeek(day);
    const daySlots = slotsByDow[dow];

    for (let i = 0; i < daySlots.length; i++) {
      const slot = daySlots[i];
      if (!slot.weekSet.has(weekNum)) continue;

      const start = dateAtMinutes(day, slot.startMin);
      const end = dateAtMinutes(day, slot.endMin);
      if (end.getTime() <= start.getTime()) continue;

      result.push({
        courseId: slot.courseId,
        courseSlotId: slot.courseSlotId,
        title: slot.title,
        start,
        end,
      });
    }
  }

  result.sort((a, b) => a.start.getTime() - b.start.getTime() || a.end.getTime() - b.end.getTime());
  return result;
}

/**
 * Expand UnavailableSlot rules into concrete Date intervals across [startDate, endDate] (inclusive of both calendar days).
 */
export function expandUnavailableToIntervals(
  unavailableSlots: UnavailableSlot[],
  startDate: Date,
  endDate: Date
): ExpandedUnavailableInterval[] {
  const startDay = startOfLocalDay(startDate);
  const endDay = startOfLocalDay(endDate);
  if (endDay.getTime() < startDay.getTime() || unavailableSlots.length === 0) {
    return [];
  }

  const dailySlots: PrecomputedUnavailableSlot[] = [];
  const weeklySlotsByDow: PrecomputedUnavailableSlot[][] = [[], [], [], [], [], [], [], []];
  const dateSlotsByDate = new Map<string, PrecomputedUnavailableSlot[]>();

  for (const slot of unavailableSlots) {
    const startMin = timeStrToMinutes(slot.startTime);
    const endMin = timeStrToMinutes(slot.endTime);
    if (endMin <= startMin) continue;

    const item: PrecomputedUnavailableSlot = {
      id: slot.id,
      label: slot.label,
      startMin,
      endMin,
    };

    if (slot.date) {
      const list = dateSlotsByDate.get(slot.date);
      if (list) list.push(item);
      else dateSlotsByDate.set(slot.date, [item]);
    } else if (slot.dayOfWeek != null) {
      const bucket = weeklySlotsByDow[slot.dayOfWeek];
      if (bucket) bucket.push(item);
    } else {
      dailySlots.push(item);
    }
  }

  const result: ExpandedUnavailableInterval[] = [];
  const totalDays = diffDays(startDay, endDay);

  for (let offset = 0; offset <= totalDays; offset++) {
    const day = addDays(startDay, offset);
    const dateStr = formatLocalDate(day);
    const dow = getDayOfWeek(day);

    for (let i = 0; i < dailySlots.length; i++) {
      const slot = dailySlots[i];
      const start = dateAtMinutes(day, slot.startMin);
      const end = dateAtMinutes(day, slot.endMin);
      if (end.getTime() > start.getTime()) {
        result.push({ id: slot.id, label: slot.label, start, end });
      }
    }

    const dowSlots = weeklySlotsByDow[dow];
    for (let i = 0; i < dowSlots.length; i++) {
      const slot = dowSlots[i];
      const start = dateAtMinutes(day, slot.startMin);
      const end = dateAtMinutes(day, slot.endMin);
      if (end.getTime() > start.getTime()) {
        result.push({ id: slot.id, label: slot.label, start, end });
      }
    }

    const dateSlots = dateSlotsByDate.get(dateStr);
    if (dateSlots) {
      for (let i = 0; i < dateSlots.length; i++) {
        const slot = dateSlots[i];
        const start = dateAtMinutes(day, slot.startMin);
        const end = dateAtMinutes(day, slot.endMin);
        if (end.getTime() > start.getTime()) {
          result.push({ id: slot.id, label: slot.label, start, end });
        }
      }
    }
  }

  result.sort((a, b) => a.start.getTime() - b.start.getTime() || a.end.getTime() - b.end.getTime());
  return result;
}

/**
 * Expand FixedEvent entries into concrete Date intervals (handling allDay events cleanly).
 */
export function expandFixedEventsToIntervals(
  fixedEvents: FixedEvent[]
): ExpandedFixedEventInterval[] {
  const result: ExpandedFixedEventInterval[] = [];
  for (const ev of fixedEvents) {
    let rawStart: Date;
    let rawEnd: Date;
    try {
      rawStart = parseLocalDateTime(ev.startTime);
      rawEnd = parseLocalDateTime(ev.endTime);
    } catch {
      continue;
    }

    let start: Date;
    let end: Date;
    if (ev.allDay) {
      start = startOfLocalDay(rawStart);
      if (
        rawEnd.getTime() > start.getTime() &&
        rawEnd.getHours() === 0 &&
        rawEnd.getMinutes() === 0 &&
        rawEnd.getSeconds() === 0 &&
        rawEnd.getMilliseconds() === 0
      ) {
        end = rawEnd;
      } else {
        end = addDays(startOfLocalDay(rawEnd), 1);
      }
    } else {
      start = rawStart;
      end = rawEnd;
    }

    if (end.getTime() <= start.getTime()) continue;
    result.push({
      id: ev.id,
      title: ev.title,
      start,
      end,
    });
  }
  result.sort((a, b) => a.start.getTime() - b.start.getTime() || a.end.getTime() - b.end.getTime());
  return result;
}

/**
 * Determine whether a positive duration `total` can be partitioned into `k >= 1` chunks
 * all lying within `[minBlock, maxBlock]`.
 */
function canPartitionStrictlyWithinBounds(
  total: number,
  minBlock: number,
  maxBlock: number
): boolean {
  if (total <= 0 || minBlock <= 0 || maxBlock < minBlock) return false;
  const minK = Math.ceil(total / maxBlock - EPSILON);
  const maxK = Math.floor(total / minBlock + EPSILON);
  return minK >= 1 && minK <= maxK;
}

interface ParsedBlock {
  block: Block;
  task?: Task;
  start: Date;
  end: Date;
  dateStr: string;
  durationMin: number;
}

/**
 * Independently verify all hard constraints (FR-304 + Q1/Q2/Q7/Q8) for a schedule.
 */
export function validateSchedule(params: ValidateScheduleParams): ValidationResult {
  const {
    blocks,
    tasks,
    courses,
    courseSlots,
    fixedEvents,
    settings,
    constraints,
    now,
    checkPastForDraftsOnly = true,
  } = params;

  const violations: ValidationViolation[] = [];
  const taskMap = new Map(tasks.map((t) => [t.id, t]));

  // Filter out blocks belonging to abandoned tasks
  const activeBlocks = blocks.filter((b) => taskMap.get(b.taskId)?.status !== 'abandoned');
  if (activeBlocks.length === 0) {
    return { valid: true, violations: [] };
  }

  const parsedBlocks: ParsedBlock[] = [];
  let minDate: Date | null = null;
  let maxDate: Date | null = null;

  for (const block of activeBlocks) {
    let start: Date;
    let end: Date;
    try {
      start = parseLocalDateTime(block.startTime);
      end = parseLocalDateTime(block.endTime);
    } catch {
      violations.push({
        code: 'INVALID_TIME_RANGE',
        message: `排程块时间格式非法：${block.startTime} ~ ${block.endTime}`,
        blockId: block.id,
        taskId: block.taskId,
      });
      continue;
    }

    const durationMin = minutesBetween(start, end);
    if (durationMin <= 0) {
      violations.push({
        code: 'INVALID_TIME_RANGE',
        message: `排程块结束时间必须晚于开始时间`,
        blockId: block.id,
        taskId: block.taskId,
      });
      continue;
    }

    const dateStr = formatLocalDate(start);
    parsedBlocks.push({
      block,
      task: taskMap.get(block.taskId),
      start,
      end,
      dateStr,
      durationMin,
    });

    if (!minDate || start.getTime() < minDate.getTime()) minDate = start;
    if (!maxDate || end.getTime() > maxDate.getTime()) maxDate = end;
  }

  if (parsedBlocks.length === 0) {
    return { valid: violations.length === 0, violations };
  }

  // Expand fixed occupancy intervals across the full span of blocks
  const rangeStart = startOfLocalDay(minDate!);
  const rangeEnd = startOfLocalDay(maxDate!);
  const courseIntervals = expandCourseSlotsToIntervals(
    courseSlots,
    courses,
    settings,
    rangeStart,
    rangeEnd
  );
  const unavailableIntervals = expandUnavailableToIntervals(
    constraints.unavailableSlots,
    rangeStart,
    rangeEnd
  );
  const fixedEventIntervals = expandFixedEventsToIntervals(fixedEvents);

  const courseIntervalsByDate = bucketIntervalsByDate(courseIntervals);
  const unavailableIntervalsByDate = bucketIntervalsByDate(unavailableIntervals);
  const fixedEventIntervalsByDate = bucketIntervalsByDate(
    fixedEventIntervals,
    rangeStart,
    rangeEnd
  );

  const dailyStartMin = timeStrToMinutes(constraints.dailyStartTime);
  const dailyEndMin = timeStrToMinutes(constraints.dailyEndTime);
  const dayNightBoundaryMin = timeStrToMinutes(constraints.dayNightBoundary || '18:00');
  const effectiveDailyCap = getEffectiveMaxDailyMinutes(constraints);
  const todayStr = now ? formatLocalDate(now) : null;

  // 1. Pairwise block overlap check (sorted by start time)
  const sortedByStart = [...parsedBlocks].sort(
    (a, b) => a.start.getTime() - b.start.getTime() || a.end.getTime() - b.end.getTime()
  );

  for (let i = 0; i < sortedByStart.length; i++) {
    const a = sortedByStart[i];
    for (let j = i + 1; j < sortedByStart.length; j++) {
      const b = sortedByStart[j];
      if (b.start.getTime() >= a.end.getTime()) break;
      if (overlaps(a.start, a.end, b.start, b.end)) {
        violations.push({
          code: 'BLOCK_OVERLAP',
          message: `排程块 ${a.block.id} 与 ${b.block.id} 时间重叠`,
          blockId: a.block.id,
          relatedBlockId: b.block.id,
          taskId: a.block.taskId,
          date: a.dateStr,
        });
      }
    }
  }

  // Group blocks by task and by date for aggregate checks
  const blocksByTask = new Map<string, ParsedBlock[]>();
  const blocksByDate = new Map<string, ParsedBlock[]>();

  for (const pb of parsedBlocks) {
    const tList = blocksByTask.get(pb.block.taskId);
    if (tList) tList.push(pb);
    else blocksByTask.set(pb.block.taskId, [pb]);

    const dList = blocksByDate.get(pb.dateStr);
    if (dList) dList.push(pb);
    else blocksByDate.set(pb.dateStr, [pb]);
  }

  // 2..5 & 9: Per-block checks
  for (const pb of parsedBlocks) {
    const { block, task, start, end, dateStr, durationMin } = pb;
    const isCompleted = block.status === 'completed';

    // Historical completed blocks are already done — don't fail them on updated availability/deadline/past rules
    if (!isCompleted) {
      const sameDay = isSameLocalDate(start, end);
      const exactMidnight = !sameDay && isExactNextMidnight(start, end);
      const singleDaySpan = sameDay || exactMidnight;

      // 2a. Course overlap (bucketed by dateStr)
      const ci = findFirstOverlapInBuckets(
        start,
        end,
        dateStr,
        singleDaySpan,
        courseIntervalsByDate
      );
      if (ci) {
        violations.push({
          code: 'OCCUPIES_COURSE',
          message: `排程块与课程《${ci.title}》时间冲突`,
          blockId: block.id,
          taskId: block.taskId,
          date: dateStr,
        });
      }

      // 2b. Fixed event overlap (bucketed by dateStr)
      const fe = findFirstOverlapInBuckets(
        start,
        end,
        dateStr,
        singleDaySpan,
        fixedEventIntervalsByDate
      );
      if (fe) {
        violations.push({
          code: 'OCCUPIES_FIXED_EVENT',
          message: `排程块与固定事件「${fe.title}」时间冲突`,
          blockId: block.id,
          taskId: block.taskId,
          date: dateStr,
        });
      }

      // 2c. Unavailable slot overlap (bucketed by dateStr)
      const ui = findFirstOverlapInBuckets(
        start,
        end,
        dateStr,
        singleDaySpan,
        unavailableIntervalsByDate
      );
      if (ui) {
        violations.push({
          code: 'OCCUPIES_UNAVAILABLE',
          message: `排程块与不可用时段「${ui.label}」重叠`,
          blockId: block.id,
          taskId: block.taskId,
          date: dateStr,
        });
      }

      // 2d. Daily available window
      const startMin = getMinutesOfDay(start);
      const endMin = sameDay ? getMinutesOfDay(end) : exactMidnight ? FULL_DAY_MIN : FULL_DAY_MIN + 1;

      if ((!sameDay && !exactMidnight) || startMin < dailyStartMin - EPSILON || endMin > dailyEndMin + EPSILON) {
        violations.push({
          code: 'OUTSIDE_DAILY_WINDOW',
          message: `排程块超出每日可用时段 [${constraints.dailyStartTime}, ${constraints.dailyEndTime}]`,
          blockId: block.id,
          taskId: block.taskId,
          date: dateStr,
        });
      }

      // 3. Task deadline
      if (task?.deadline) {
        const deadlineDate = parseLocalDateTime(task.deadline);
        if (end.getTime() > deadlineDate.getTime()) {
          violations.push({
            code: 'EXCEEDS_DEADLINE',
            message: `排程块结束时间晚于任务「${task.title}」截止时间`,
            blockId: block.id,
            taskId: block.taskId,
            date: dateStr,
          });
        }
      }

      // 4. Past check (Q7)
      if (now) {
        const shouldCheckPast = checkPastForDraftsOnly
          ? block.status === 'draft'
          : block.status !== 'locked';
        if (shouldCheckPast && start.getTime() < now.getTime()) {
          violations.push({
            code: 'IN_THE_PAST',
            message: `排程块开始时间早于当前时刻`,
            blockId: block.id,
            taskId: block.taskId,
            date: dateStr,
          });
        }
      }

      // 5. Duration bounds [minBlockMinutes, maxBlockMinutes] (with exact-remainder exemption per Q2)
      if (durationMin > constraints.maxBlockMinutes + EPSILON) {
        violations.push({
          code: 'INVALID_DURATION',
          message: `排程块时长 ${Math.round(durationMin)} 分钟超过单块上限 ${constraints.maxBlockMinutes} 分钟`,
          blockId: block.id,
          taskId: block.taskId,
          date: dateStr,
        });
      } else if (durationMin < constraints.minBlockMinutes - EPSILON) {
        const allowedRemainder = isAllowedShortRemainder(pb, blocksByTask.get(block.taskId) ?? [], constraints);
        if (!allowedRemainder) {
          violations.push({
            code: 'INVALID_DURATION',
            message: `排程块时长 ${Math.round(durationMin)} 分钟低于单块下限 ${constraints.minBlockMinutes} 分钟`,
            blockId: block.id,
            taskId: block.taskId,
            date: dateStr,
          });
        }
      }

      // 9. Time preference (Q8)
      if (task && task.timePreference !== 'any') {
        if (task.timePreference === 'day') {
          if (
            (!sameDay && !exactMidnight) ||
            startMin < DAY_START_PREF_MIN - EPSILON ||
            endMin > dayNightBoundaryMin + EPSILON
          ) {
            violations.push({
              code: 'TIME_PREFERENCE_VIOLATION',
              message: `任务「${task.title}」要求仅白天时段（06:00-${constraints.dayNightBoundary}）`,
              blockId: block.id,
              taskId: block.taskId,
              date: dateStr,
            });
          }
        } else if (task.timePreference === 'night') {
          if (
            (!sameDay && !exactMidnight) ||
            startMin < dayNightBoundaryMin - EPSILON ||
            endMin > FULL_DAY_MIN + EPSILON
          ) {
            violations.push({
              code: 'TIME_PREFERENCE_VIOLATION',
              message: `任务「${task.title}」要求仅晚间时段（${constraints.dayNightBoundary}-24:00）`,
              blockId: block.id,
              taskId: block.taskId,
              date: dateStr,
            });
          }
        }
      }
    }
  }

  // 6 & 8: Per-day checks (daily cap + break interval)
  for (const [dateStr, dayBlocks] of blocksByDate.entries()) {
    const isPastDay = todayStr !== null && dateStr < todayStr;

    // 6. Daily cap (skip historical completed blocks on past days)
    const countedForCap = isPastDay
      ? dayBlocks.filter((pb) => pb.block.status !== 'completed')
      : dayBlocks;
    const totalDayMinutes = countedForCap.reduce((sum, pb) => sum + pb.durationMin, 0);
    if (countedForCap.length > 0 && totalDayMinutes > effectiveDailyCap + EPSILON) {
      violations.push({
        code: 'EXCEEDS_DAILY_CAP',
        message: `${dateStr} 累计排程 ${Math.round(totalDayMinutes)} 分钟，超过当日有效上限 ${effectiveDailyCap} 分钟`,
        date: dateStr,
      });
    }

    // 8. Adjacent break interval on same day (Q8)
    if (constraints.breakMinutes > 0 && dayBlocks.length > 1) {
      const sortedDay = [...dayBlocks].sort(
        (a, b) => a.start.getTime() - b.start.getTime() || a.end.getTime() - b.end.getTime()
      );
      for (let i = 0; i < sortedDay.length - 1; i++) {
        const prev = sortedDay[i];
        const curr = sortedDay[i + 1];
        if (prev.block.status === 'completed' && curr.block.status === 'completed') {
          continue;
        }
        const gapMin = minutesBetween(prev.end, curr.start);
        // Overlapping pairs are already reported under BLOCK_OVERLAP; here check 0 <= gap < breakMinutes
        if (gapMin >= -EPSILON && gapMin < constraints.breakMinutes - EPSILON) {
          violations.push({
            code: 'BREAK_VIOLATION',
            message: `相邻排程块间隔 ${Math.max(0, Math.round(gapMin))} 分钟，低于休息间隔要求 ${constraints.breakMinutes} 分钟`,
            blockId: curr.block.id,
            relatedBlockId: prev.block.id,
            taskId: curr.block.taskId,
            date: dateStr,
          });
        }
      }
    }
  }

  // 7. Per-task duration & unsplittable checks
  for (const [taskId, taskBlocks] of blocksByTask.entries()) {
    const task = taskMap.get(taskId);
    if (!task || task.status === 'abandoned') continue;

    if (!task.splittable && taskBlocks.length > 1) {
      violations.push({
        code: 'UNSPLITTABLE_SPLIT',
        message: `不可拆分任务「${task.title}」被拆分为 ${taskBlocks.length} 个块`,
        taskId,
      });
    }

    const totalTaskMin = taskBlocks.reduce((sum, pb) => sum + pb.durationMin, 0);
    const hasMutableBlock = taskBlocks.some(
      (pb) => pb.block.status !== 'completed' && pb.block.status !== 'locked'
    );

    if (totalTaskMin > task.estimatedMinutes + EPSILON) {
      violations.push({
        code: 'TASK_DURATION_MISMATCH',
        message: `任务「${task.title}」已排总时长 ${Math.round(totalTaskMin)} 分钟超过预计耗时 ${task.estimatedMinutes} 分钟`,
        taskId,
      });
    } else if (totalTaskMin < task.estimatedMinutes - EPSILON && hasMutableBlock) {
      violations.push({
        code: 'TASK_DURATION_MISMATCH',
        message: `任务「${task.title}」已排总时长 ${Math.round(totalTaskMin)} 分钟不等于预计耗时 ${task.estimatedMinutes} 分钟`,
        taskId,
      });
    }
  }

  return {
    valid: violations.length === 0,
    violations,
  };
}

/**
 * Check whether a block with duration < minBlockMinutes is a valid exact remainder (FR-304 ④ & Q2).
 */
function isAllowedShortRemainder(
  pb: ParsedBlock,
  allTaskBlocks: ParsedBlock[],
  constraints: Constraints
): boolean {
  const { task, durationMin } = pb;
  if (!task) return false;

  // Case 1: Entire task estimatedMinutes is smaller than minBlockMinutes -> exact match allowed
  if (task.estimatedMinutes < constraints.minBlockMinutes - EPSILON) {
    return (
      allTaskBlocks.length === 1 &&
      Math.abs(durationMin - task.estimatedMinutes) <= EPSILON
    );
  }

  // Only splittable tasks (or single remaining block after completed/locked blocks) can have a short remainder
  const shortNonCompleted = allTaskBlocks.filter(
    (b) => b.block.status !== 'completed' && b.durationMin < constraints.minBlockMinutes - EPSILON
  );
  if (shortNonCompleted.length !== 1 || shortNonCompleted[0].block.id !== pb.block.id) {
    return false;
  }

  // Case 2: Pre-existing completed/locked blocks left a remaining amount < minBlockMinutes
  const fixedBlocks = allTaskBlocks.filter(
    (b) => b.block.id !== pb.block.id && (b.block.status === 'completed' || b.block.status === 'locked')
  );
  const fixedSum = fixedBlocks.reduce((s, b) => s + b.durationMin, 0);
  const remainingAfterFixed = task.estimatedMinutes - fixedSum;
  if (
    remainingAfterFixed > 0 &&
    remainingAfterFixed < constraints.minBlockMinutes - EPSILON &&
    Math.abs(durationMin - remainingAfterFixed) <= EPSILON
  ) {
    return true;
  }

  // Case 3: Splittable task with 2+ blocks whose remaining minutes mathematically cannot be partitioned
  // strictly into [minBlockMinutes, maxBlockMinutes] (e.g., 100m with min=60, max=90 -> 60 + 40).
  if (task.splittable) {
    const effectiveCapMax = Math.min(
      constraints.maxBlockMinutes,
      getEffectiveMaxDailyMinutes(constraints)
    );
    const completedSum = allTaskBlocks
      .filter((b) => b.block.status === 'completed')
      .reduce((s, b) => s + b.durationMin, 0);
    const remainingAfterCompleted = task.estimatedMinutes - completedSum;
    const nonCompletedBlocks = allTaskBlocks.filter((b) => b.block.status !== 'completed');
    const nonCompletedSum = nonCompletedBlocks.reduce((s, b) => s + b.durationMin, 0);
    if (
      nonCompletedBlocks.length >= 2 &&
      Math.abs(nonCompletedSum - remainingAfterCompleted) <= EPSILON &&
      !canPartitionStrictlyWithinBounds(
        remainingAfterCompleted,
        constraints.minBlockMinutes,
        effectiveCapMax
      )
    ) {
      const othersValid = nonCompletedBlocks
        .filter((b) => b.block.id !== pb.block.id)
        .every(
          (b) =>
            b.durationMin >= constraints.minBlockMinutes - EPSILON &&
            b.durationMin <= constraints.maxBlockMinutes + EPSILON
        );
      if (othersValid) return true;
    }
  }

  return false;
}

/**
 * Find the earliest fixed event overlapping [targetStart, targetEnd), skipping events
 * strictly outside [startDateStr, endDateStr] via fast date-prefix checks.
 */
function findFirstOverlappingFixedEvent(
  fixedEvents: FixedEvent[],
  startDateStr: string,
  endDateStr: string,
  targetStart: Date,
  targetEnd: Date
): ExpandedFixedEventInterval | null {
  let earliest: ExpandedFixedEventInterval | null = null;

  for (let i = 0; i < fixedEvents.length; i++) {
    const ev = fixedEvents[i];
    const startPrefix = tryExtractLocalDatePrefix(ev.startTime);
    const endPrefix = tryExtractLocalDatePrefix(ev.endTime);
    if (
      startPrefix !== null &&
      endPrefix !== null &&
      (endPrefix < startDateStr || startPrefix > endDateStr)
    ) {
      continue;
    }

    let rawStart: Date;
    let rawEnd: Date;
    try {
      rawStart = parseLocalDateTime(ev.startTime);
      rawEnd = parseLocalDateTime(ev.endTime);
    } catch {
      continue;
    }

    let start: Date;
    let end: Date;
    if (ev.allDay) {
      start = startOfLocalDay(rawStart);
      if (
        rawEnd.getTime() > start.getTime() &&
        rawEnd.getHours() === 0 &&
        rawEnd.getMinutes() === 0 &&
        rawEnd.getSeconds() === 0 &&
        rawEnd.getMilliseconds() === 0
      ) {
        end = rawEnd;
      } else {
        end = addDays(startOfLocalDay(rawEnd), 1);
      }
    } else {
      start = rawStart;
      end = rawEnd;
    }

    if (end.getTime() <= start.getTime()) continue;
    if (!overlaps(targetStart, targetEnd, start, end)) continue;

    if (
      !earliest ||
      start.getTime() < earliest.start.getTime() ||
      (start.getTime() === earliest.start.getTime() && end.getTime() < earliest.end.getTime())
    ) {
      earliest = { id: ev.id, title: ev.title, start, end };
    }
  }

  return earliest;
}

/**
 * Real-time drag / resize validation for a single block move (FR-502).
 * Checks all constraints relevant to the moved/resized block on its target date
 * and task without expanding the full semester horizon or validating unrelated blocks.
 */
export function validateSingleBlockMove(
  params: ValidateSingleBlockMoveParams
): ValidationResult {
  const {
    blockId,
    newStart,
    newEnd,
    blocks,
    tasks,
    courses,
    courseSlots,
    fixedEvents,
    settings,
    constraints,
    now,
  } = params;

  const target = blocks.find((b) => b.id === blockId);
  if (!target) {
    return {
      valid: false,
      violations: [
        {
          code: 'INVALID_TIME_RANGE',
          message: `未找到排程块 ${blockId}`,
          blockId,
        },
      ],
    };
  }

  let parsedNewStart: Date;
  let parsedNewEnd: Date;
  try {
    parsedNewStart = parseLocalDateTime(newStart);
    parsedNewEnd = parseLocalDateTime(newEnd);
  } catch {
    return {
      valid: false,
      violations: [
        {
          code: 'INVALID_TIME_RANGE',
          message: `目标时间格式非法`,
          blockId,
        },
      ],
    };
  }

  if (parsedNewEnd.getTime() <= parsedNewStart.getTime()) {
    return {
      valid: false,
      violations: [
        {
          code: 'INVALID_TIME_RANGE',
          message: `结束时间必须晚于开始时间`,
          blockId,
          taskId: target.taskId,
        },
      ],
    };
  }

  const taskMap = new Map(tasks.map((t) => [t.id, t]));
  const targetTask = taskMap.get(target.taskId);
  if (targetTask?.status === 'abandoned') {
    return { valid: true, violations: [] };
  }

  const oldDuration = minutesBetween(target.startTime, target.endTime);
  const newDuration = minutesBetween(parsedNewStart, parsedNewEnd);
  const isResize = Math.abs(newDuration - oldDuration) > EPSILON;

  // Treat the moved block as draft during validation so IN_THE_PAST and all active rules apply
  const movedStatus = target.status === 'completed' ? ('completed' as const) : ('draft' as const);
  const movedBlock: Block = {
    ...target,
    startTime: newStart,
    endTime: newEnd,
    status: movedStatus,
  };
  const movedDateStr = formatLocalDate(parsedNewStart);
  const movedParsedBlock: ParsedBlock = {
    block: movedBlock,
    task: targetTask,
    start: parsedNewStart,
    end: parsedNewEnd,
    dateStr: movedDateStr,
    durationMin: newDuration,
  };

  const movedStartDay = startOfLocalDay(parsedNewStart);
  const movedLastDay = getIntervalLastDay(parsedNewStart, parsedNewEnd);
  const movedEndDateStr = formatLocalDate(movedLastDay);

  // Collect only active blocks relevant to:
  // 1) movedDateStr (for daily cap & adjacent break check)
  // 2) [parsedNewStart, parsedNewEnd) overlap check
  // 3) target.taskId (for short-remainder, splittable & duration checks)
  const dayBlocks: ParsedBlock[] = [movedParsedBlock];
  const overlapCandidates: ParsedBlock[] = [movedParsedBlock];
  const targetTaskBlocks: ParsedBlock[] = [movedParsedBlock];

  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.id === blockId) continue;
    const task = taskMap.get(b.taskId);
    if (task?.status === 'abandoned') continue;

    const isSameTask = b.taskId === target.taskId;
    if (!isSameTask) {
      const startPrefix = tryExtractLocalDatePrefix(b.startTime);
      const endPrefix = tryExtractLocalDatePrefix(b.endTime);
      if (
        startPrefix !== null &&
        endPrefix !== null &&
        (endPrefix < movedDateStr || startPrefix > movedEndDateStr)
      ) {
        continue;
      }
    }

    let bStart: Date;
    let bEnd: Date;
    try {
      bStart = parseLocalDateTime(b.startTime);
      bEnd = parseLocalDateTime(b.endTime);
    } catch {
      continue;
    }
    const bDuration = minutesBetween(bStart, bEnd);
    if (bDuration <= 0) continue;

    const bDateStr = formatLocalDate(bStart);
    const pb: ParsedBlock = {
      block: b,
      task,
      start: bStart,
      end: bEnd,
      dateStr: bDateStr,
      durationMin: bDuration,
    };

    if (isSameTask) {
      targetTaskBlocks.push(pb);
    }
    if (bDateStr === movedDateStr) {
      dayBlocks.push(pb);
    }
    if (overlaps(parsedNewStart, parsedNewEnd, bStart, bEnd)) {
      overlapCandidates.push(pb);
    }
  }

  const violations: ValidationViolation[] = [];

  // 1. Pairwise block overlap check involving movedBlock
  if (overlapCandidates.length > 1) {
    overlapCandidates.sort(
      (a, b) => a.start.getTime() - b.start.getTime() || a.end.getTime() - b.end.getTime()
    );
    for (let i = 0; i < overlapCandidates.length; i++) {
      const a = overlapCandidates[i];
      for (let j = i + 1; j < overlapCandidates.length; j++) {
        const b = overlapCandidates[j];
        if (b.start.getTime() >= a.end.getTime()) break;
        if (a.block.id !== blockId && b.block.id !== blockId) continue;
        if (overlaps(a.start, a.end, b.start, b.end)) {
          violations.push({
            code: 'BLOCK_OVERLAP',
            message: `排程块 ${a.block.id} 与 ${b.block.id} 时间重叠`,
            blockId: a.block.id,
            relatedBlockId: b.block.id,
            taskId: a.block.taskId,
            date: a.dateStr,
          });
        }
      }
    }
  }

  // 2..5 & 9: Per-block checks for movedBlock (skip if completed)
  if (movedStatus !== 'completed') {
    // 2a. Course overlap ONLY on [movedStartDay, movedLastDay]
    const courseIntervals = expandCourseSlotsToIntervals(
      courseSlots,
      courses,
      settings,
      movedStartDay,
      movedLastDay
    );
    for (let i = 0; i < courseIntervals.length; i++) {
      const ci = courseIntervals[i];
      if (overlaps(parsedNewStart, parsedNewEnd, ci.start, ci.end)) {
        violations.push({
          code: 'OCCUPIES_COURSE',
          message: `排程块与课程《${ci.title}》时间冲突`,
          blockId: movedBlock.id,
          taskId: movedBlock.taskId,
          date: movedDateStr,
        });
        break;
      }
    }

    // 2b. Fixed event overlap ONLY on events touching [movedStartDay, movedLastDay]
    const fe = findFirstOverlappingFixedEvent(
      fixedEvents,
      movedDateStr,
      movedEndDateStr,
      parsedNewStart,
      parsedNewEnd
    );
    if (fe) {
      violations.push({
        code: 'OCCUPIES_FIXED_EVENT',
        message: `排程块与固定事件「${fe.title}」时间冲突`,
        blockId: movedBlock.id,
        taskId: movedBlock.taskId,
        date: movedDateStr,
      });
    }

    // 2c. Unavailable slot overlap ONLY on [movedStartDay, movedLastDay]
    const unavailableIntervals = expandUnavailableToIntervals(
      constraints.unavailableSlots,
      movedStartDay,
      movedLastDay
    );
    for (let i = 0; i < unavailableIntervals.length; i++) {
      const ui = unavailableIntervals[i];
      if (overlaps(parsedNewStart, parsedNewEnd, ui.start, ui.end)) {
        violations.push({
          code: 'OCCUPIES_UNAVAILABLE',
          message: `排程块与不可用时段「${ui.label}」重叠`,
          blockId: movedBlock.id,
          taskId: movedBlock.taskId,
          date: movedDateStr,
        });
        break;
      }
    }

    // 2d. Daily available window
    const dailyStartMin = timeStrToMinutes(constraints.dailyStartTime);
    const dailyEndMin = timeStrToMinutes(constraints.dailyEndTime);
    const dayNightBoundaryMin = timeStrToMinutes(constraints.dayNightBoundary || '18:00');
    const sameDay = isSameLocalDate(parsedNewStart, parsedNewEnd);
    const exactMidnight = !sameDay && isExactNextMidnight(parsedNewStart, parsedNewEnd);
    const startMin = getMinutesOfDay(parsedNewStart);
    const endMin = sameDay
      ? getMinutesOfDay(parsedNewEnd)
      : exactMidnight
        ? FULL_DAY_MIN
        : FULL_DAY_MIN + 1;

    if (
      (!sameDay && !exactMidnight) ||
      startMin < dailyStartMin - EPSILON ||
      endMin > dailyEndMin + EPSILON
    ) {
      violations.push({
        code: 'OUTSIDE_DAILY_WINDOW',
        message: `排程块超出每日可用时段 [${constraints.dailyStartTime}, ${constraints.dailyEndTime}]`,
        blockId: movedBlock.id,
        taskId: movedBlock.taskId,
        date: movedDateStr,
      });
    }

    // 3. Task deadline
    if (targetTask?.deadline) {
      const deadlineDate = parseLocalDateTime(targetTask.deadline);
      if (parsedNewEnd.getTime() > deadlineDate.getTime()) {
        violations.push({
          code: 'EXCEEDS_DEADLINE',
          message: `排程块结束时间晚于任务「${targetTask.title}」截止时间`,
          blockId: movedBlock.id,
          taskId: movedBlock.taskId,
          date: movedDateStr,
        });
      }
    }

    // 4. Past check (Q7)
    if (now && parsedNewStart.getTime() < now.getTime()) {
      violations.push({
        code: 'IN_THE_PAST',
        message: `排程块开始时间早于当前时刻`,
        blockId: movedBlock.id,
        taskId: movedBlock.taskId,
        date: movedDateStr,
      });
    }

    // 5. Duration bounds [minBlockMinutes, maxBlockMinutes] (with exact-remainder exemption per Q2)
    if (newDuration > constraints.maxBlockMinutes + EPSILON) {
      violations.push({
        code: 'INVALID_DURATION',
        message: `排程块时长 ${Math.round(newDuration)} 分钟超过单块上限 ${constraints.maxBlockMinutes} 分钟`,
        blockId: movedBlock.id,
        taskId: movedBlock.taskId,
        date: movedDateStr,
      });
    } else if (newDuration < constraints.minBlockMinutes - EPSILON) {
      const allowedRemainder = isAllowedShortRemainder(
        movedParsedBlock,
        targetTaskBlocks,
        constraints
      );
      if (!allowedRemainder) {
        violations.push({
          code: 'INVALID_DURATION',
          message: `排程块时长 ${Math.round(newDuration)} 分钟低于单块下限 ${constraints.minBlockMinutes} 分钟`,
          blockId: movedBlock.id,
          taskId: movedBlock.taskId,
          date: movedDateStr,
        });
      }
    }

    // 9. Time preference (Q8)
    if (targetTask && targetTask.timePreference !== 'any') {
      if (targetTask.timePreference === 'day') {
        if (
          (!sameDay && !exactMidnight) ||
          startMin < DAY_START_PREF_MIN - EPSILON ||
          endMin > dayNightBoundaryMin + EPSILON
        ) {
          violations.push({
            code: 'TIME_PREFERENCE_VIOLATION',
            message: `任务「${targetTask.title}」要求仅白天时段（06:00-${constraints.dayNightBoundary}）`,
            blockId: movedBlock.id,
            taskId: movedBlock.taskId,
            date: movedDateStr,
          });
        }
      } else if (targetTask.timePreference === 'night') {
        if (
          (!sameDay && !exactMidnight) ||
          startMin < dayNightBoundaryMin - EPSILON ||
          endMin > FULL_DAY_MIN + EPSILON
        ) {
          violations.push({
            code: 'TIME_PREFERENCE_VIOLATION',
            message: `任务「${targetTask.title}」要求仅晚间时段（${constraints.dayNightBoundary}-24:00）`,
            blockId: movedBlock.id,
            taskId: movedBlock.taskId,
            date: movedDateStr,
          });
        }
      }
    }
  }

  // 6. Daily cap on movedDateStr
  const effectiveDailyCap = getEffectiveMaxDailyMinutes(constraints);
  const todayStr = now ? formatLocalDate(now) : null;
  const isPastDay = todayStr !== null && movedDateStr < todayStr;
  let countedCount = 0;
  let totalDayMinutes = 0;
  for (let i = 0; i < dayBlocks.length; i++) {
    const pb = dayBlocks[i];
    if (isPastDay && pb.block.status === 'completed') continue;
    countedCount++;
    totalDayMinutes += pb.durationMin;
  }
  if (countedCount > 0 && totalDayMinutes > effectiveDailyCap + EPSILON) {
    violations.push({
      code: 'EXCEEDS_DAILY_CAP',
      message: `${movedDateStr} 累计排程 ${Math.round(totalDayMinutes)} 分钟，超过当日有效上限 ${effectiveDailyCap} 分钟`,
      date: movedDateStr,
    });
  }

  // 8. Adjacent break interval on movedDateStr involving movedBlock (Q8)
  if (constraints.breakMinutes > 0 && dayBlocks.length > 1) {
    dayBlocks.sort(
      (a, b) => a.start.getTime() - b.start.getTime() || a.end.getTime() - b.end.getTime()
    );
    for (let i = 0; i < dayBlocks.length - 1; i++) {
      const prev = dayBlocks[i];
      const curr = dayBlocks[i + 1];
      if (prev.block.id !== blockId && curr.block.id !== blockId) continue;
      if (prev.block.status === 'completed' && curr.block.status === 'completed') {
        continue;
      }
      const gapMin = minutesBetween(prev.end, curr.start);
      if (gapMin >= -EPSILON && gapMin < constraints.breakMinutes - EPSILON) {
        violations.push({
          code: 'BREAK_VIOLATION',
          message: `相邻排程块间隔 ${Math.max(0, Math.round(gapMin))} 分钟，低于休息间隔要求 ${constraints.breakMinutes} 分钟`,
          blockId: curr.block.id,
          relatedBlockId: prev.block.id,
          taskId: curr.block.taskId,
          date: movedDateStr,
        });
      }
    }
  }

  // 7. Per-task duration & unsplittable checks for target.taskId only
  if (targetTask) {
    if (!targetTask.splittable && targetTaskBlocks.length > 1) {
      violations.push({
        code: 'UNSPLITTABLE_SPLIT',
        message: `不可拆分任务「${targetTask.title}」被拆分为 ${targetTaskBlocks.length} 个块`,
        taskId: target.taskId,
      });
    }

    if (!isResize) {
      let totalTaskMin = 0;
      let hasMutableBlock = false;
      for (let i = 0; i < targetTaskBlocks.length; i++) {
        const pb = targetTaskBlocks[i];
        totalTaskMin += pb.durationMin;
        if (pb.block.status !== 'completed' && pb.block.status !== 'locked') {
          hasMutableBlock = true;
        }
      }
      if (totalTaskMin > targetTask.estimatedMinutes + EPSILON) {
        violations.push({
          code: 'TASK_DURATION_MISMATCH',
          message: `任务「${targetTask.title}」已排总时长 ${Math.round(totalTaskMin)} 分钟超过预计耗时 ${targetTask.estimatedMinutes} 分钟`,
          taskId: target.taskId,
        });
      } else if (totalTaskMin < targetTask.estimatedMinutes - EPSILON && hasMutableBlock) {
        violations.push({
          code: 'TASK_DURATION_MISMATCH',
          message: `任务「${targetTask.title}」已排总时长 ${Math.round(totalTaskMin)} 分钟不等于预计耗时 ${targetTask.estimatedMinutes} 分钟`,
          taskId: target.taskId,
        });
      }
    }
  }

  return {
    valid: violations.length === 0,
    violations,
  };
}
