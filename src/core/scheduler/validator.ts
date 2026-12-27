/**
 * Independent deterministic hard-constraint validator (FR-304, NFR-6, Q1/Q2/Q7/Q8).
 * Pure functions — zero DOM, zero network, zero mutation.
 */

import {
  addDays,
  combineDateAndTime,
  diffDays,
  formatLocalDate,
  getDayOfWeek,
  getWeekNumberForDate,
  isSameLocalDate,
  minutesBetween,
  overlaps,
  parseLocalDate,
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
  const result: ExpandedCourseInterval[] = [];

  const totalDays = diffDays(startDay, endDay);
  for (let offset = 0; offset <= totalDays; offset++) {
    const day = addDays(startDay, offset);
    const weekNum = getWeekNumberForDate(day, settings.termStartDate);
    if (weekNum < 1) continue;
    const dow = getDayOfWeek(day);

    for (const slot of courseSlots) {
      if (slot.dayOfWeek !== dow) continue;
      if (!slot.weeks.includes(weekNum)) continue;

      const startPeriod = periodMap.get(slot.startPeriod);
      const endPeriod = periodMap.get(slot.endPeriod);
      if (!startPeriod || !endPeriod) continue;

      const start = combineDateAndTime(day, startPeriod.startTime);
      const end = combineDateAndTime(day, endPeriod.endTime);
      if (end.getTime() <= start.getTime()) continue;

      const course = courseMap.get(slot.courseId);
      result.push({
        courseId: slot.courseId,
        courseSlotId: slot.id,
        title: course ? course.name : slot.courseId,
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

  const result: ExpandedUnavailableInterval[] = [];
  const totalDays = diffDays(startDay, endDay);

  for (let offset = 0; offset <= totalDays; offset++) {
    const day = addDays(startDay, offset);
    const dateStr = formatLocalDate(day);
    const dow = getDayOfWeek(day);

    for (const slot of unavailableSlots) {
      if (slot.date) {
        if (slot.date !== dateStr) continue;
      } else if (slot.dayOfWeek != null) {
        if (slot.dayOfWeek !== dow) continue;
      }

      const start = combineDateAndTime(day, slot.startTime);
      const end = combineDateAndTime(day, slot.endTime);
      if (end.getTime() <= start.getTime()) continue;

      result.push({
        id: slot.id,
        label: slot.label,
        start,
        end,
      });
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
      // 2a. Course overlap
      for (const ci of courseIntervals) {
        if (overlaps(start, end, ci.start, ci.end)) {
          violations.push({
            code: 'OCCUPIES_COURSE',
            message: `排程块与课程《${ci.title}》时间冲突`,
            blockId: block.id,
            taskId: block.taskId,
            date: dateStr,
          });
          break;
        }
      }

      // 2b. Fixed event overlap
      for (const fe of fixedEventIntervals) {
        if (overlaps(start, end, fe.start, fe.end)) {
          violations.push({
            code: 'OCCUPIES_FIXED_EVENT',
            message: `排程块与固定事件「${fe.title}」时间冲突`,
            blockId: block.id,
            taskId: block.taskId,
            date: dateStr,
          });
          break;
        }
      }

      // 2c. Unavailable slot overlap
      for (const ui of unavailableIntervals) {
        if (overlaps(start, end, ui.start, ui.end)) {
          violations.push({
            code: 'OCCUPIES_UNAVAILABLE',
            message: `排程块与不可用时段「${ui.label}」重叠`,
            blockId: block.id,
            taskId: block.taskId,
            date: dateStr,
          });
          break;
        }
      }

      // 2d. Daily available window
      const sameDay = isSameLocalDate(start, end);
      const exactMidnight = !sameDay && isExactNextMidnight(start, end);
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
 * Real-time drag / resize validation for a single block move (FR-502).
 * Checks all constraints relevant to the moved/resized block without failing due to
 * unrelated pre-existing conflicts on other days.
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

  const oldDuration = minutesBetween(target.startTime, target.endTime);
  const newDuration = minutesBetween(parsedNewStart, parsedNewEnd);
  const isResize = Math.abs(newDuration - oldDuration) > EPSILON;

  // Treat the moved block as draft during validation so IN_THE_PAST and all active rules apply
  const updatedBlocks = blocks.map((b) =>
    b.id === blockId
      ? {
          ...b,
          startTime: newStart,
          endTime: newEnd,
          status: b.status === 'completed' ? ('completed' as const) : ('draft' as const),
        }
      : b
  );

  const fullResult = validateSchedule({
    blocks: updatedBlocks,
    tasks,
    courses,
    courseSlots,
    fixedEvents,
    settings,
    constraints,
    now,
    checkPastForDraftsOnly: true,
  });

  const movedDateStr = formatLocalDate(parsedNewStart);
  const relevant = fullResult.violations.filter((v) => {
    if (v.blockId === blockId || v.relatedBlockId === blockId) {
      return true;
    }
    if (v.code === 'EXCEEDS_DAILY_CAP' && v.date === movedDateStr) {
      return true;
    }
    if (v.taskId === target.taskId && v.code === 'TASK_DURATION_MISMATCH') {
      // During live resize drag, task.estimatedMinutes has not been updated yet
      return !isResize;
    }
    if (v.taskId === target.taskId && v.code === 'UNSPLITTABLE_SPLIT') {
      return true;
    }
    return false;
  });

  return {
    valid: relevant.length === 0,
    violations: relevant,
  };
}
