/**
 * Macro study workload estimator, coverage gap analyzer, and remediation calculators (M4).
 * Implements FR-401..FR-404, FR-407, Q3, Q4, AC-07.
 *
 * Pure module: zero DOM, zero network, zero runtime side effects.
 */

import {
  FAMILIARITY_COEFFICIENTS,
  type Block,
  type Constraints,
  type Course,
  type CourseGapReport,
  type CourseSlot,
  type FixedEvent,
  type PeriodItem,
  type Settings,
  type StudyProfile,
  type Task,
} from '../types';
import {
  addDays,
  diffDays,
  formatLocalDate,
  getDayOfWeek,
  getWeekNumberForDate,
  isSameLocalDate,
  minutesBetween,
  parseLocalDate,
  parseLocalDateTime,
  timeStrToMinutes,
} from '../dateUtils';

const DEFAULT_FALLBACK_TARGET_HOURS = 20;
const SEMESTER_WEEKS_FOR_TARGET = 16;
const MINUTES_PER_HOUR = 60;
const DEFAULT_AVAILABILITY_RATIO = 0.8;
const DEFAULT_WEEKS_BEFORE_EXAM = 4;

interface MinuteInterval {
  start: number;
  end: number;
}

export interface ComputeCourseGapReportParams {
  course: Course;
  profile: StudyProfile;
  courses: Course[];
  courseSlots: CourseSlot[];
  fixedEvents: FixedEvent[];
  tasks: Task[];
  blocks: Block[];
  settings: Settings;
  constraints: Constraints;
  now?: Date;
}

/**
 * Merge overlapping or adjacent half-open minute intervals [start, end).
 */
function mergeIntervals(intervals: MinuteInterval[]): MinuteInterval[] {
  const valid = intervals
    .filter((item) => item.end > item.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);

  if (valid.length === 0) {
    return [];
  }

  const merged: MinuteInterval[] = [{ ...valid[0] }];
  for (let i = 1; i < valid.length; i++) {
    const current = valid[i];
    const last = merged[merged.length - 1];
    if (current.start <= last.end) {
      if (current.end > last.end) {
        last.end = current.end;
      }
    } else {
      merged.push({ ...current });
    }
  }
  return merged;
}

/**
 * Clip an interval to [minBound, maxBound] and return null if empty.
 */
function clipInterval(
  start: number,
  end: number,
  minBound: number,
  maxBound: number
): MinuteInterval | null {
  const clippedStart = Math.max(start, minBound);
  const clippedEnd = Math.min(end, maxBound);
  if (clippedEnd <= clippedStart) {
    return null;
  }
  return { start: clippedStart, end: clippedEnd };
}

/**
 * Clamp a numeric value to [min, max].
 */
function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.min(max, Math.max(min, value));
}

/**
 * Resolve start/end minute-of-day for a CourseSlot using the configured period table.
 */
function resolveCourseSlotMinutes(
  slot: CourseSlot,
  periodMap: Map<number, PeriodItem>
): MinuteInterval | null {
  const startPeriod = periodMap.get(slot.startPeriod);
  const endPeriod = periodMap.get(slot.endPeriod);
  if (!startPeriod || !endPeriod) {
    return null;
  }
  const start = timeStrToMinutes(startPeriod.startTime);
  const end = timeStrToMinutes(endPeriod.endTime);
  if (end <= start) {
    return null;
  }
  return { start, end };
}

/**
 * Convert a datetime range [rangeStart, rangeEnd] into minute-of-day [0, 1440] on `dayDate`.
 */
function clipDateTimeRangeToDay(
  rangeStart: Date,
  rangeEnd: Date,
  dayStart: Date,
  nextDayStart: Date
): MinuteInterval | null {
  const startMs = Math.max(rangeStart.getTime(), dayStart.getTime());
  const endMs = Math.min(rangeEnd.getTime(), nextDayStart.getTime());
  if (endMs <= startMs) {
    return null;
  }
  const startMin = (startMs - dayStart.getTime()) / 60_000;
  const endMin = (endMs - dayStart.getTime()) / 60_000;
  return { start: startMin, end: endMin };
}

/**
 * Compute typical/average weekly academic hours (1 period = 1 hour per FR-402)
 * for a course from its timetable slots.
 *
 * For courses with alternating (odd/even) or partial-week slots, computes the
 * average periods per active week across all active weeks of that course.
 */
export function computeCourseWeeklyHours(
  courseId: string,
  courseSlots: CourseSlot[]
): number {
  const slots = courseSlots.filter((slot) => slot.courseId === courseId);
  if (slots.length === 0) {
    return 0;
  }

  const activeWeeks = new Set<number>();
  let totalPeriodWeeks = 0;
  let fallbackSingleWeekPeriods = 0;

  for (const slot of slots) {
    const periods = Math.max(0, slot.endPeriod - slot.startPeriod + 1);
    if (periods === 0) {
      continue;
    }
    fallbackSingleWeekPeriods += periods;

    const uniqueSlotWeeks = new Set(
      slot.weeks.filter((w) => Number.isFinite(w) && w > 0)
    );
    if (uniqueSlotWeeks.size > 0) {
      totalPeriodWeeks += periods * uniqueSlotWeeks.size;
      for (const w of uniqueSlotWeeks) {
        activeWeeks.add(w);
      }
    }
  }

  if (activeWeeks.size === 0) {
    return fallbackSingleWeekPeriods;
  }

  const average = totalPeriodWeeks / activeWeeks.size;
  return Math.round(average * 10) / 10;
}

/**
 * FR-402: Suggested study target minutes = weeklyHours * 16 * settings.studyTargetCoeff * 60.
 * Falls back to 20 hours (1200 minutes) when weeklyHours is 0.
 */
export function getSuggestedTargetMinutes(
  course: Course,
  courseSlots: CourseSlot[],
  settings: Settings
): number {
  const derivedWeeklyHours = computeCourseWeeklyHours(course.id, courseSlots);
  const weeklyHours =
    derivedWeeklyHours > 0
      ? derivedWeeklyHours
      : course.weeklyHours > 0
        ? course.weeklyHours
        : 0;

  if (weeklyHours <= 0) {
    return DEFAULT_FALLBACK_TARGET_HOURS * MINUTES_PER_HOUR;
  }

  const coeff =
    Number.isFinite(settings.studyTargetCoeff) && settings.studyTargetCoeff > 0
      ? settings.studyTargetCoeff
      : 0.5;

  return Math.round(
    weeklyHours * SEMESTER_WEEKS_FOR_TARGET * coeff * MINUTES_PER_HOUR
  );
}

/**
 * FR-403: Compute total invested minutes for a course automatically from:
 * 1. Completed blocks of tasks belonging to `courseId` (using `block.actualMinutes ?? minutesBetween(start, end)`), plus
 * 2. Completed non-container tasks of `courseId` that have no completed blocks (using `task.actualMinutes ?? task.estimatedMinutes`).
 */
export function computeInvestedMinutes(
  courseId: string,
  tasks: Task[],
  blocks: Block[]
): number {
  const courseTasks = tasks.filter(
    (task) => task.courseId === courseId && !task.isContainer
  );
  if (courseTasks.length === 0) {
    return 0;
  }

  const courseTaskIds = new Set(courseTasks.map((task) => task.id));
  const taskIdsWithCompletedBlocks = new Set<string>();
  let totalMinutes = 0;

  for (const block of blocks) {
    if (block.status !== 'completed' || !courseTaskIds.has(block.taskId)) {
      continue;
    }
    taskIdsWithCompletedBlocks.add(block.taskId);
    const duration =
      block.actualMinutes != null && Number.isFinite(block.actualMinutes)
        ? Math.max(0, block.actualMinutes)
        : Math.max(0, minutesBetween(block.startTime, block.endTime));
    totalMinutes += duration;
  }

  for (const task of courseTasks) {
    if (
      task.status !== 'completed' ||
      taskIdsWithCompletedBlocks.has(task.id)
    ) {
      continue;
    }
    const duration =
      task.actualMinutes != null && Number.isFinite(task.actualMinutes)
        ? Math.max(0, task.actualMinutes)
        : Math.max(0, task.estimatedMinutes);
    totalMinutes += duration;
  }

  return Math.round(totalMinutes);
}

/**
 * FR-404 & Q4: Remaining study demand in minutes:
 * max(0, round(targetMinutes * (1 - FAMILIARITY_COEFFICIENTS[familiarity]) - investedMinutes)).
 */
export function computeRemainingMinutes(
  profile: StudyProfile,
  investedMinutes: number
): number {
  const coeff = FAMILIARITY_COEFFICIENTS[profile.familiarity];
  const raw = profile.targetMinutes * (1 - coeff) - investedMinutes;
  return Math.max(0, Math.round(raw));
}

/**
 * FR-407 & Q3: Compute macro coverage gap report for a course.
 *
 * Daily-capped formula over each day from `windowStart` (= max(today, examDate - weeksBeforeExam * 7))
 * up to `examDate` (exclusive; using remaining portion after `now` on today):
 *   dayFreeMinutes = free time inside [effectiveDayStart, dailyEndTime] minus courses, fixed events, unavailable slots
 *   effectiveMaxDailyMinutes = floor(maxDailyMinutes * (1 - bufferRatio))
 *   usableCap = min(dayFreeMinutes, effectiveMaxDailyMinutes)
 *   dayOtherScheduledMinutes = non-completed scheduled blocks on that day that are NOT study blocks of THIS course
 *   availableMinutes = round(sum(max(0, usableCap - dayOtherScheduledMinutes)) * availabilityRatio)
 *   gapMinutes = max(0, remainingMinutes - availableMinutes)
 */
export function computeCourseGapReport(
  params: ComputeCourseGapReportParams
): CourseGapReport {
  const {
    course,
    profile,
    courseSlots,
    fixedEvents,
    tasks,
    blocks,
    settings,
    constraints,
    now = new Date(),
  } = params;

  const investedMinutes = computeInvestedMinutes(course.id, tasks, blocks);
  const familiarityCoeff = FAMILIARITY_COEFFICIENTS[profile.familiarity];
  const remainingMinutes = computeRemainingMinutes(profile, investedMinutes);

  const taskById = new Map<string, Task>();
  for (const task of tasks) {
    taskById.set(task.id, task);
  }

  const scheduledStudyBlocksCount = blocks.filter((block) => {
    if (block.status === 'completed') {
      return false;
    }
    const task = taskById.get(block.taskId);
    return Boolean(
      task && task.courseId === course.id && task.source === 'study'
    );
  }).length;

  const examDate = profile.examDate ? profile.examDate.trim() : null;
  if (!examDate) {
    return {
      courseId: course.id,
      courseName: course.name,
      examDate: null,
      daysUntilExam: null,
      targetMinutes: profile.targetMinutes,
      investedMinutes,
      familiarity: profile.familiarity,
      familiarityCoeff,
      remainingMinutes,
      availableMinutes: 0,
      gapMinutes: 0,
      canCover: true,
      scheduledStudyBlocksCount,
      isEstimate: true,
    };
  }

  const examDay = parseLocalDate(examDate);
  const today = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    0,
    0,
    0,
    0
  );
  const daysUntilExam = diffDays(today, examDay);

  if (daysUntilExam <= 0) {
    return {
      courseId: course.id,
      courseName: course.name,
      examDate,
      daysUntilExam,
      targetMinutes: profile.targetMinutes,
      investedMinutes,
      familiarity: profile.familiarity,
      familiarityCoeff,
      remainingMinutes,
      availableMinutes: 0,
      gapMinutes: remainingMinutes,
      canCover: remainingMinutes === 0,
      scheduledStudyBlocksCount,
      isEstimate: true,
    };
  }

  const weeksBeforeExam =
    Number.isFinite(profile.weeksBeforeExam) && profile.weeksBeforeExam > 0
      ? Math.round(profile.weeksBeforeExam)
      : DEFAULT_WEEKS_BEFORE_EXAM;
  const planStartCandidate = addDays(examDay, -weeksBeforeExam * 7);
  const windowStart =
    diffDays(today, planStartCandidate) > 0 ? planStartCandidate : today;

  const dailyStartMin = timeStrToMinutes(constraints.dailyStartTime);
  const dailyEndMin = timeStrToMinutes(constraints.dailyEndTime);
  const nowMin = now.getHours() * 60 + now.getMinutes();

  const bufferRatio = clamp(constraints.bufferRatio, 0, 0.99);
  const effectiveMaxDailyMinutes = Math.max(
    0,
    Math.floor(constraints.maxDailyMinutes * (1 - bufferRatio))
  );
  const availabilityRatio = Number.isFinite(constraints.availabilityRatio)
    ? clamp(constraints.availabilityRatio, 0, 1)
    : DEFAULT_AVAILABILITY_RATIO;

  const periodMap = new Map<number, PeriodItem>();
  for (const period of settings.periods) {
    periodMap.set(period.period, period);
  }

  // Pre-parse fixed events and other-scheduled blocks once for speed.
  const parsedEvents = fixedEvents.map((event) => ({
    event,
    start: parseLocalDateTime(event.startTime),
    end: parseLocalDateTime(event.endTime),
  }));

  const otherScheduledBlocks = blocks
    .filter((block) => {
      if (block.status === 'completed') {
        return false;
      }
      const task = taskById.get(block.taskId);
      const isThisCourseStudyBlock = Boolean(
        task && task.courseId === course.id && task.source === 'study'
      );
      return !isThisCourseStudyBlock;
    })
    .map((block) => ({
      block,
      start: parseLocalDateTime(block.startTime),
      end: parseLocalDateTime(block.endTime),
    }));

  let rawAvailableMinutes = 0;
  const totalWindowDays = diffDays(windowStart, examDay);

  for (let offset = 0; offset < totalWindowDays; offset++) {
    const dayDate = addDays(windowStart, offset);
    const nextDayDate = addDays(dayDate, 1);
    const dayDateStr = formatLocalDate(dayDate);
    const isToday = isSameLocalDate(dayDate, today);

    const effectiveDayStartMin = isToday
      ? Math.max(dailyStartMin, nowMin)
      : dailyStartMin;

    if (effectiveDayStartMin >= dailyEndMin) {
      continue;
    }

    const dow = getDayOfWeek(dayDate);
    const weekNumber = getWeekNumberForDate(dayDate, settings.termStartDate);
    const busyIntervals: MinuteInterval[] = [];

    // 1. Course slots occurring on this day & semester week
    for (const slot of courseSlots) {
      if (slot.dayOfWeek !== dow || !slot.weeks.includes(weekNumber)) {
        continue;
      }
      const slotRange = resolveCourseSlotMinutes(slot, periodMap);
      if (!slotRange) {
        continue;
      }
      const clipped = clipInterval(
        slotRange.start,
        slotRange.end,
        effectiveDayStartMin,
        dailyEndMin
      );
      if (clipped) {
        busyIntervals.push(clipped);
      }
    }

    // 2. Fixed events overlapping this day
    for (const { event, start, end } of parsedEvents) {
      if (event.allDay) {
        const startDay = parseLocalDate(event.startTime);
        const endDay = parseLocalDate(event.endTime);
        const endExclusive =
          diffDays(startDay, endDay) === 0 ? addDays(startDay, 1) : endDay;
        if (
          dayDate.getTime() >= startDay.getTime() &&
          dayDate.getTime() < endExclusive.getTime()
        ) {
          busyIntervals.push({ start: effectiveDayStartMin, end: dailyEndMin });
        }
        continue;
      }

      const dayClip = clipDateTimeRangeToDay(start, end, dayDate, nextDayDate);
      if (!dayClip) {
        continue;
      }
      const clipped = clipInterval(
        dayClip.start,
        dayClip.end,
        effectiveDayStartMin,
        dailyEndMin
      );
      if (clipped) {
        busyIntervals.push(clipped);
      }
    }

    // 3. Unavailable slots matching this day
    for (const unavailable of constraints.unavailableSlots) {
      const matchesDate = Boolean(
        unavailable.date && unavailable.date === dayDateStr
      );
      const matchesWeekly =
        !unavailable.date &&
        unavailable.dayOfWeek != null &&
        unavailable.dayOfWeek === dow;
      const matchesDaily =
        !unavailable.date && unavailable.dayOfWeek == null;

      if (!matchesDate && !matchesWeekly && !matchesDaily) {
        continue;
      }

      const uStart = timeStrToMinutes(unavailable.startTime);
      const uEnd = timeStrToMinutes(unavailable.endTime);
      const clipped = clipInterval(
        uStart,
        uEnd,
        effectiveDayStartMin,
        dailyEndMin
      );
      if (clipped) {
        busyIntervals.push(clipped);
      }
    }

    const mergedBusy = mergeIntervals(busyIntervals);
    const busyMinutes = mergedBusy.reduce(
      (sum, item) => sum + (item.end - item.start),
      0
    );
    const dayFreeMinutes = Math.max(
      0,
      dailyEndMin - effectiveDayStartMin - busyMinutes
    );

    const usableCap = Math.min(dayFreeMinutes, effectiveMaxDailyMinutes);

    // 4. Other scheduled non-completed blocks (non-study tasks + other courses' study blocks)
    const otherBlockIntervals: MinuteInterval[] = [];
    for (const { start, end } of otherScheduledBlocks) {
      const dayClip = clipDateTimeRangeToDay(start, end, dayDate, nextDayDate);
      if (!dayClip) {
        continue;
      }
      const clipped = clipInterval(
        dayClip.start,
        dayClip.end,
        effectiveDayStartMin,
        dailyEndMin
      );
      if (clipped) {
        otherBlockIntervals.push(clipped);
      }
    }
    const dayOtherScheduledMinutes = mergeIntervals(otherBlockIntervals).reduce(
      (sum, item) => sum + (item.end - item.start),
      0
    );

    const dayAvailable = Math.max(0, usableCap - dayOtherScheduledMinutes);
    rawAvailableMinutes += dayAvailable;
  }

  const availableMinutes = Math.round(rawAvailableMinutes * availabilityRatio);
  const gapMinutes = Math.max(0, remainingMinutes - availableMinutes);
  const canCover = gapMinutes === 0;

  return {
    courseId: course.id,
    courseName: course.name,
    examDate,
    daysUntilExam,
    targetMinutes: profile.targetMinutes,
    investedMinutes,
    familiarity: profile.familiarity,
    familiarityCoeff,
    remainingMinutes,
    availableMinutes,
    gapMinutes,
    canCover,
    scheduledStudyBlocksCount,
    isEstimate: true,
  };
}

// ============================================================================
// FR-407 Remediation Action Calculators (shared by UI and tests)
// ============================================================================

/**
 * Remediation 1: Increase daily maximum schedulable minutes (default +60 min).
 */
export function applyIncreaseDailyLimit(
  constraints: Constraints,
  deltaMinutes = 60
): Constraints {
  const dailyWindow = Math.max(
    0,
    timeStrToMinutes(constraints.dailyEndTime) -
      timeStrToMinutes(constraints.dailyStartTime)
  );
  const maxAllowed = Math.max(constraints.maxDailyMinutes, dailyWindow || 720);
  const nextMax = Math.min(
    maxAllowed,
    Math.max(0, Math.round(constraints.maxDailyMinutes + deltaMinutes))
  );
  return {
    ...constraints,
    maxDailyMinutes: nextMax,
  };
}

/**
 * Remediation 2: Reduce course target study investment by `reduceHours` hours (default 4h).
 */
export function applyReduceTargetHours(
  profile: StudyProfile,
  reduceHours = 4
): StudyProfile {
  const reduceMinutes = Math.max(0, Math.round(reduceHours * MINUTES_PER_HOUR));
  return {
    ...profile,
    targetMinutes: Math.max(0, profile.targetMinutes - reduceMinutes),
  };
}

/**
 * Remediation 3: Start studying earlier by increasing `weeksBeforeExam` (default +2 weeks).
 */
export function applyStartEarlier(
  profile: StudyProfile,
  extraWeeks = 2
): StudyProfile {
  const currentWeeks =
    Number.isFinite(profile.weeksBeforeExam) && profile.weeksBeforeExam > 0
      ? Math.round(profile.weeksBeforeExam)
      : DEFAULT_WEEKS_BEFORE_EXAM;
  const nextWeeks = Math.min(16, Math.max(1, currentWeeks + Math.round(extraWeeks)));
  return {
    ...profile,
    weeksBeforeExam: nextWeeks,
  };
}
