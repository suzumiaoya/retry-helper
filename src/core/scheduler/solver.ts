/**
 * Deterministic Greedy + Scoring Scheduler (FR-305, FR-306, FR-307, FR-406, NFR-6).
 * Pure functions — zero DOM, zero network, zero LLM calls, 100% reproducible.
 */

import {
  addDays,
  addMinutes,
  diffDays,
  formatLocalDate,
  formatLocalDateTime,
  getWeekMonday,
  minutesBetween,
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
  InfeasibleTaskReport,
  ScheduleResult,
  Settings,
  StudyProfile,
  Task,
  TaskPriority,
} from '../types';
import { generateBlockReason } from './reasons';
import {
  expandCourseSlotsToIntervals,
  expandFixedEventsToIntervals,
  expandUnavailableToIntervals,
  getEffectiveMaxDailyMinutes,
  validateSchedule,
} from './validator';

export interface SolveScheduleParams {
  tasks: Task[];
  existingBlocks: Block[];
  courses: Course[];
  courseSlots: CourseSlot[];
  fixedEvents: FixedEvent[];
  studyProfiles: Record<string, StudyProfile>;
  settings: Settings;
  constraints: Constraints;
  now?: Date;
  horizonDays?: number;
  targetTaskIds?: string[];
}

interface MinuteInterval {
  start: number;
  end: number;
}

interface DayOccupiedBlock {
  startMin: number;
  endMin: number;
  taskId: string;
  courseId?: string | null;
  isStudy: boolean;
}

interface DaySlotState {
  dayIndex: number;
  date: Date;
  dateStr: string;
  fixedBusy: MinuteInterval[];
  blocks: DayOccupiedBlock[];
  scheduledMinutes: number;
  cachedFreeIntervals?: MinuteInterval[] | null;
  cachedFreeBreakMinutes?: number;
}

interface TaskPlanItem {
  task: Task;
  effectivePriority: TaskPriority;
  examBoosted: boolean;
  remainingMinutes: number;
  keptBlockCount: number;
  deadlineMs: number | null;
  estimatedChunks: number;
}

interface CandidatePlacement {
  dayIndex: number;
  startMin: number;
  endMin: number;
  score: number;
  scoreBreakdown: Record<string, number>;
}

const EPSILON = 1e-6;
const DAY_PREF_START_MIN = 6 * 60; // 06:00
const FULL_DAY_MIN = 24 * 60; // 1440
const MAX_HORIZON_DAYS = 90;

const PRIORITY_RANK: Record<TaskPriority, number> = {
  high: 3,
  medium: 2,
  low: 1,
};

const PRIORITY_SCORE: Record<TaskPriority, number> = {
  high: 15,
  medium: 8,
  low: 2,
};

function startOfLocalDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0);
}

/**
 * Round `date` UP to the next multiple of `granularityMinutes`, strictly >= `date`.
 */
function ceilDateToGranularity(date: Date, granularityMinutes: number): Date {
  const gran = Math.max(1, Math.round(granularityMinutes));
  const ms = date.getTime();
  const baseDay = startOfLocalDay(date);
  const elapsedMs = ms - baseDay.getTime();
  const granMs = gran * 60_000;
  const steps = Math.ceil(elapsedMs / granMs);
  return new Date(baseDay.getTime() + steps * granMs);
}

function ceilToStep(value: number, step: number): number {
  const s = Math.max(1, Math.round(step));
  return Math.ceil(value / s - EPSILON) * s;
}

function floorToStep(value: number, step: number): number {
  const s = Math.max(1, Math.round(step));
  return Math.floor(value / s + EPSILON) * s;
}

function mergeIntervals(intervals: MinuteInterval[]): MinuteInterval[] {
  if (intervals.length <= 1) return intervals.map((i) => ({ ...i }));
  const sorted = [...intervals].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: MinuteInterval[] = [{ ...sorted[0] }];
  for (let i = 1; i < sorted.length; i++) {
    const curr = sorted[i];
    const last = merged[merged.length - 1];
    if (curr.start <= last.end) {
      if (curr.end > last.end) last.end = curr.end;
    } else {
      merged.push({ ...curr });
    }
  }
  return merged;
}

function subtractIntervals(
  windowStart: number,
  windowEnd: number,
  busy: MinuteInterval[]
): MinuteInterval[] {
  if (windowEnd <= windowStart) return [];
  if (busy.length === 0) return [{ start: windowStart, end: windowEnd }];

  const free: MinuteInterval[] = [];
  let cursor = windowStart;

  for (const b of busy) {
    if (b.end <= cursor) continue;
    if (b.start >= windowEnd) break;
    if (b.start > cursor) {
      free.push({ start: cursor, end: Math.min(b.start, windowEnd) });
    }
    if (b.end > cursor) {
      cursor = b.end;
    }
    if (cursor >= windowEnd) break;
  }

  if (cursor < windowEnd) {
    free.push({ start: cursor, end: windowEnd });
  }
  return free;
}

function formatHours(minutes: number): string {
  const hours = minutes / 60;
  if (Math.abs(hours - Math.round(hours)) < 0.05) {
    return `${Math.round(hours)} 小时`;
  }
  return `${hours.toFixed(1)} 小时`;
}

function canPartitionStrictly(total: number, minBlock: number, maxBlock: number): boolean {
  if (total <= 0 || minBlock <= 0 || maxBlock < minBlock) return false;
  const minK = Math.ceil(total / maxBlock - EPSILON);
  const maxK = Math.floor(total / minBlock + EPSILON);
  return minK >= 1 && minK <= maxK;
}

/**
 * Partition `total` minutes into `count` chunks all within `[minBlock, capMax]`,
 * aligning as closely as possible to `granularityMinutes`.
 */
function buildBalancedChunks(
  total: number,
  count: number,
  minBlock: number,
  capMax: number,
  gran: number
): number[] | null {
  if (count < 1) return null;
  if (count * minBlock > total + EPSILON || count * capMax < total - EPSILON) {
    return null;
  }

  const chunks = new Array<number>(count).fill(minBlock);
  let remaining = total - count * minBlock;

  // Distribute remaining minutes evenly in granularity steps first
  const step = Math.max(1, Math.round(gran));
  if (remaining >= step) {
    let progressed = true;
    while (remaining >= step - EPSILON && progressed) {
      progressed = false;
      for (let i = 0; i < count && remaining >= step - EPSILON; i++) {
        const room = capMax - chunks[i];
        if (room >= step - EPSILON) {
          chunks[i] += step;
          remaining -= step;
          progressed = true;
        }
      }
    }
  }

  // Distribute any sub-granularity remainder
  if (remaining > EPSILON) {
    for (let i = 0; i < count && remaining > EPSILON; i++) {
      const room = capMax - chunks[i];
      if (room > EPSILON) {
        const add = Math.min(room, remaining);
        chunks[i] += add;
        remaining -= add;
      }
    }
  }

  if (remaining > EPSILON) return null;

  // Round cleanly to integer minutes while preserving exact sum
  const rounded = chunks.map((c) => Math.round(c));
  const diff = Math.round(total) - rounded.reduce((s, v) => s + v, 0);
  if (diff !== 0) {
    rounded[0] += diff;
  }
  return rounded;
}

/**
 * Build candidate chunking plans for a splittable task (preferred first, then finer & coarser fallbacks).
 */
function generateChunkPlans(
  total: number,
  minBlock: number,
  capMax: number,
  gran: number
): number[][] {
  if (total <= 0 || capMax <= 0) return [];

  // Single block smaller than minBlock (exact remainder allowed per Q2)
  if (total < minBlock) {
    return total <= capMax ? [[total]] : [];
  }

  // If daily cap itself is smaller than minBlock and total >= minBlock, cannot satisfy minBlock
  if (capMax < minBlock) {
    return [];
  }

  const plans: number[][] = [];
  const seen = new Set<string>();
  const addPlan = (plan: number[] | null) => {
    if (!plan || plan.length === 0) return;
    const key = plan.join(',');
    if (!seen.has(key)) {
      seen.add(key);
      plans.push(plan);
    }
  };

  if (canPartitionStrictly(total, minBlock, capMax)) {
    const minCount = Math.max(1, Math.ceil(total / capMax - EPSILON));
    const maxCount = Math.max(minCount, Math.floor(total / minBlock + EPSILON));
    const preferredChunk = Math.min(capMax, Math.max(minBlock, 60));
    const prefCount = Math.min(
      maxCount,
      Math.max(minCount, Math.round(total / preferredChunk))
    );

    const countsToTry: number[] = [prefCount];
    // Try slightly finer splits (good when gaps are narrow)
    if (prefCount + 1 <= maxCount) countsToTry.push(prefCount + 1);
    const midUp = Math.ceil((prefCount + maxCount) / 2);
    if (midUp > prefCount + 1 && midUp < maxCount) countsToTry.push(midUp);
    if (maxCount > prefCount) countsToTry.push(maxCount);
    // Try coarser splits (good when fewer large gaps exist)
    if (prefCount - 1 >= minCount) countsToTry.push(prefCount - 1);
    if (minCount < prefCount) countsToTry.push(minCount);

    for (const c of countsToTry) {
      addPlan(buildBalancedChunks(total, c, minBlock, capMax, gran));
    }
  } else {
    // Mathematically impossible to partition strictly into [minBlock, capMax]
    // (e.g., total=100, min=60, capMax=90 -> k=1 main chunk + 1 remainder chunk < minBlock).
    const fullCount = Math.floor(total / capMax);
    if (fullCount >= 1) {
      const remainder = total - fullCount * minBlock;
      if (remainder > 0 && remainder < minBlock) {
        addPlan([...new Array<number>(fullCount).fill(minBlock), remainder]);
      }
      const maxRem = total - fullCount * capMax;
      if (maxRem > 0 && maxRem < minBlock) {
        addPlan([...new Array<number>(fullCount).fill(capMax), maxRem]);
      }
    }
  }

  return plans;
}

/**
 * Compute allowed [windowStart, windowEnd] in minutes-of-day for a task on a given day.
 */
function getTaskDayWindow(
  day: DaySlotState,
  task: Task,
  dailyStartMin: number,
  dailyEndMin: number,
  dayNightBoundaryMin: number,
  effectiveNowMin: number,
  effectiveNowDayStr: string,
  deadlineDayStr: string | null,
  deadlineMin: number
): MinuteInterval | null {
  let winStart = dailyStartMin;
  let winEnd = dailyEndMin;

  // Past cutoff on the first active day
  if (day.dateStr < effectiveNowDayStr) {
    return null;
  }
  if (day.dateStr === effectiveNowDayStr) {
    if (effectiveNowMin > winStart) winStart = effectiveNowMin;
  }

  // Time preference (Q8)
  if (task.timePreference === 'day') {
    winStart = Math.max(winStart, DAY_PREF_START_MIN);
    winEnd = Math.min(winEnd, dayNightBoundaryMin);
  } else if (task.timePreference === 'night') {
    winStart = Math.max(winStart, dayNightBoundaryMin);
    winEnd = Math.min(winEnd, FULL_DAY_MIN);
  }

  // Deadline cutoff
  if (deadlineDayStr !== null) {
    if (day.dateStr > deadlineDayStr) {
      return null;
    }
    if (day.dateStr === deadlineDayStr) {
      winEnd = Math.min(winEnd, deadlineMin);
    }
  }

  if (winEnd <= winStart) return null;
  return { start: winStart, end: winEnd };
}

/**
 * Compute free intervals for a day respecting fixed occupancy and scheduled blocks + breakMinutes.
 * Caches full-day free intervals on `day.cachedFreeIntervals` and clips to `window` to avoid
 * redundant sorting and interval merging across candidate checks.
 */
function getDayFreeIntervals(
  day: DaySlotState,
  window: MinuteInterval,
  breakMinutes: number
): MinuteInterval[] {
  if (window.end <= window.start) return [];

  let fullDayFree =
    day.cachedFreeBreakMinutes === breakMinutes ? day.cachedFreeIntervals : null;

  if (!fullDayFree) {
    let merged: MinuteInterval[];
    if (day.blocks.length === 0) {
      merged = day.fixedBusy;
    } else {
      const combinedBusy: MinuteInterval[] = [...day.fixedBusy];
      for (let i = 0; i < day.blocks.length; i++) {
        const b = day.blocks[i];
        combinedBusy.push({
          start: Math.max(0, b.startMin - breakMinutes),
          end: Math.min(FULL_DAY_MIN, b.endMin + breakMinutes),
        });
      }
      merged = mergeIntervals(combinedBusy);
    }
    fullDayFree = subtractIntervals(0, FULL_DAY_MIN, merged);
    day.cachedFreeIntervals = fullDayFree;
    day.cachedFreeBreakMinutes = breakMinutes;
  }

  const free: MinuteInterval[] = [];
  for (let i = 0; i < fullDayFree.length; i++) {
    const g = fullDayFree[i];
    if (g.end <= window.start) continue;
    if (g.start >= window.end) break;
    const s = g.start > window.start ? g.start : window.start;
    const e = g.end < window.end ? g.end : window.end;
    if (e > s) {
      free.push({ start: s, end: e });
    }
  }
  return free;
}

/**
 * Estimate remaining usable available minutes for a task across the scheduling horizon
 * (used for informative InfeasibleTaskReport messages, FR-307).
 */
function estimateAvailableMinutesForTask(
  days: DaySlotState[],
  task: Task,
  constraints: Constraints,
  effectiveDailyCap: number,
  dailyStartMin: number,
  dailyEndMin: number,
  dayNightBoundaryMin: number,
  effectiveNow: Date,
  effectiveNowDayStr: string,
  deadlineDate: Date | null
): number {
  const effectiveNowMin = effectiveNow.getHours() * 60 + effectiveNow.getMinutes();
  const deadlineDayStr = deadlineDate ? formatLocalDate(deadlineDate) : null;
  const deadlineMin = deadlineDate
    ? deadlineDate.getHours() * 60 + deadlineDate.getMinutes()
    : FULL_DAY_MIN;

  let totalAvailable = 0;
  for (const day of days) {
    const remainingCap = effectiveDailyCap - day.scheduledMinutes;
    if (remainingCap <= 0) continue;

    const win = getTaskDayWindow(
      day,
      task,
      dailyStartMin,
      dailyEndMin,
      dayNightBoundaryMin,
      effectiveNowMin,
      effectiveNowDayStr,
      deadlineDayStr,
      deadlineMin
    );
    if (!win) continue;

    const freeGaps = getDayFreeIntervals(day, win, constraints.breakMinutes);
    let dayFree = 0;
    for (const gap of freeGaps) {
      const gapLen = gap.end - gap.start;
      if (gapLen > 0) {
        dayFree += gapLen;
      }
    }
    totalAvailable += Math.min(dayFree, remainingCap);
  }
  return Math.max(0, Math.round(totalAvailable));
}

/**
 * Score a candidate placement using FR-305 soft objectives.
 */
function scoreCandidatePlacement(params: {
  day: DaySlotState;
  totalHorizonDays: number;
  startMin: number;
  durationMin: number;
  gap: MinuteInterval;
  task: Task;
  effectivePriority: TaskPriority;
  effectiveDailyCap: number;
  minBlockMinutes: number;
  deadlineDayIndex: number | null;
}): { score: number; scoreBreakdown: Record<string, number> } {
  const {
    day,
    totalHorizonDays,
    startMin,
    durationMin,
    gap,
    task,
    effectivePriority,
    effectiveDailyCap,
    minBlockMinutes,
    deadlineDayIndex,
  } = params;

  const endMin = startMin + durationMin;

  // 1. Earlier placement & margin before deadline
  const spanDays = Math.max(1, deadlineDayIndex != null ? deadlineDayIndex + 1 : totalHorizonDays);
  const earlyDayFactor = Math.max(0, 1 - day.dayIndex / spanDays);
  const earlyTimeFactor = 1 - startMin / FULL_DAY_MIN;
  const earlyPlacement = 40 * earlyDayFactor + 8 * earlyTimeFactor;

  // 2. Priority weight
  const priorityWeight = PRIORITY_SCORE[effectivePriority];

  // 3 & 4. Spread chunks of same task and same course across different days
  let sameTaskCount = 0;
  let sameCourseCount = 0;
  const taskCourseId = task.courseId;
  const isStudyTask = task.source === 'study';
  for (let i = 0; i < day.blocks.length; i++) {
    const b = day.blocks[i];
    if (b.taskId === task.id) sameTaskCount++;
    if (taskCourseId && b.courseId === taskCourseId && (!isStudyTask || b.isStudy)) {
      sameCourseCount++;
    }
  }
  const taskSpread = sameTaskCount === 0 ? 35 : -50 * sameTaskCount;
  const courseSpread = taskCourseId
    ? sameCourseCount === 0
      ? 20
      : -22 * sameCourseCount
    : 0;

  // 5. Minimize fragmenting large free gaps
  const leftRem = startMin - gap.start;
  const rightRem = gap.end - endMin;
  let fragmentation = 0;
  if (leftRem === 0 && rightRem === 0) {
    fragmentation += 12;
  } else if (leftRem === 0 || rightRem === 0) {
    fragmentation += 6;
  }
  if (leftRem > 0 && leftRem < minBlockMinutes) {
    fragmentation -= 10;
  }
  if (rightRem > 0 && rightRem < minBlockMinutes) {
    fragmentation -= 10;
  }

  // 6. Mild daily load balance
  const loadBalance =
    effectiveDailyCap > 0
      ? 10 * Math.max(0, 1 - day.scheduledMinutes / effectiveDailyCap)
      : 0;

  const scoreBreakdown: Record<string, number> = {
    earlyPlacement: Number(earlyPlacement.toFixed(2)),
    priorityWeight,
    taskSpread,
    courseSpread,
    fragmentation,
    loadBalance: Number(loadBalance.toFixed(2)),
  };

  const score =
    earlyPlacement + priorityWeight + taskSpread + courseSpread + fragmentation + loadBalance;

  return { score, scoreBreakdown };
}

/**
 * Find the highest-scoring valid placement for a single chunk of `durationMin`.
 */
function findBestPlacementForChunk(params: {
  days: DaySlotState[];
  durationMin: number;
  task: Task;
  effectivePriority: TaskPriority;
  constraints: Constraints;
  effectiveDailyCap: number;
  dailyStartMin: number;
  dailyEndMin: number;
  dayNightBoundaryMin: number;
  effectiveNow: Date;
  effectiveNowDayStr: string;
  deadlineDate: Date | null;
  deadlineDayIndex: number | null;
}): CandidatePlacement | null {
  const {
    days,
    durationMin,
    task,
    effectivePriority,
    constraints,
    effectiveDailyCap,
    dailyStartMin,
    dailyEndMin,
    dayNightBoundaryMin,
    effectiveNow,
    effectiveNowDayStr,
    deadlineDate,
    deadlineDayIndex,
  } = params;

  const gran = Math.max(1, Math.round(constraints.slotGranularityMinutes || 15));
  const totalHorizonDays = days.length;
  const effectiveNowMin = effectiveNow.getHours() * 60 + effectiveNow.getMinutes();
  const deadlineDayStr = deadlineDate ? formatLocalDate(deadlineDate) : null;
  const deadlineMin = deadlineDate
    ? deadlineDate.getHours() * 60 + deadlineDate.getMinutes()
    : FULL_DAY_MIN;
  let best: CandidatePlacement | null = null;

  for (const day of days) {
    if (deadlineDayIndex !== null && day.dayIndex > deadlineDayIndex) {
      break;
    }
    if (day.scheduledMinutes + durationMin > effectiveDailyCap + EPSILON) {
      continue;
    }

    const win = getTaskDayWindow(
      day,
      task,
      dailyStartMin,
      dailyEndMin,
      dayNightBoundaryMin,
      effectiveNowMin,
      effectiveNowDayStr,
      deadlineDayStr,
      deadlineMin
    );
    if (!win || win.end - win.start < durationMin - EPSILON) {
      continue;
    }

    const freeGaps = getDayFreeIntervals(day, win, constraints.breakMinutes);
    for (const gap of freeGaps) {
      if (gap.end - gap.start < durationMin - EPSILON) continue;

      // Prefer granularity-aligned left-edge start; also consider right-edge and exact gapStart fallback
      const candidateStarts: number[] = [];
      const alignedLeft = ceilToStep(gap.start, gran);
      if (alignedLeft + durationMin <= gap.end + EPSILON) {
        candidateStarts.push(alignedLeft);
        const alignedRight = floorToStep(gap.end - durationMin, gran);
        if (
          alignedRight > alignedLeft &&
          alignedRight >= gap.start - EPSILON &&
          alignedRight + durationMin <= gap.end + EPSILON
        ) {
          candidateStarts.push(alignedRight);
        }
      } else {
        // Gap fits chunk only when starting at exact gap.start (e.g., right after a :40 class)
        candidateStarts.push(gap.start);
      }

      for (const startMin of candidateStarts) {
        const endMin = startMin + durationMin;
        const { score, scoreBreakdown } = scoreCandidatePlacement({
          day,
          totalHorizonDays,
          startMin,
          durationMin,
          gap,
          task,
          effectivePriority,
          effectiveDailyCap,
          minBlockMinutes: constraints.minBlockMinutes,
          deadlineDayIndex,
        });

        if (
          !best ||
          score > best.score + EPSILON ||
          (Math.abs(score - best.score) <= EPSILON &&
            (day.dayIndex < best.dayIndex ||
              (day.dayIndex === best.dayIndex && startMin < best.startMin)))
        ) {
          best = {
            dayIndex: day.dayIndex,
            startMin,
            endMin,
            score,
            scoreBreakdown,
          };
        }
      }
    }
  }

  return best;
}

function buildSuggestions(
  task: Task,
  constraints: Constraints,
  availableMinutes: number,
  requiredMinutes: number
): string[] {
  const suggestions: string[] = [];
  if (!task.splittable) {
    suggestions.push('勾选「可拆分」以利用多个零散空档');
  }
  if (!task.splittable && requiredMinutes > constraints.maxBlockMinutes) {
    suggestions.push(`调大单块最长时长（当前 ${constraints.maxBlockMinutes} 分钟）`);
  }
  if (availableMinutes < requiredMinutes) {
    suggestions.push(`提高每日最长可用时长（当前 ${constraints.maxDailyMinutes} 分钟）`);
    if (task.deadline) {
      suggestions.push('延后任务截止时间');
    }
  }
  if (task.timePreference !== 'any') {
    suggestions.push(
      `放宽时段偏好（当前限制为仅${task.timePreference === 'day' ? '白天' : '晚上'}）`
    );
  }
  if (constraints.bufferRatio > 0) {
    suggestions.push('降低每日缓冲比例以释放可用时长');
  }
  if (task.splittable && constraints.minBlockMinutes > 30) {
    suggestions.push(`调小单块最短时长（当前 ${constraints.minBlockMinutes} 分钟）`);
  }
  if (suggestions.length === 0) {
    suggestions.push('减少部分不可用时段或手动调整已有日程');
    suggestions.push('延后任务截止时间或放弃低优先级任务');
  }
  return Array.from(new Set(suggestions));
}

/**
 * Greedy + scoring deterministic schedule solver.
 */
export function solveSchedule(params: SolveScheduleParams): ScheduleResult {
  const {
    tasks,
    existingBlocks,
    courses,
    courseSlots,
    fixedEvents,
    studyProfiles,
    settings,
    constraints,
    horizonDays = 28,
    targetTaskIds,
  } = params;

  const now = params.now ? new Date(params.now.getTime()) : new Date();
  const gran = Math.max(1, Math.round(constraints.slotGranularityMinutes || 15));
  const effectiveNow = ceilDateToGranularity(now, gran);
  const effectiveNowDayStr = formatLocalDate(effectiveNow);
  const startDay = startOfLocalDay(effectiveNow);

  const taskMap = new Map(tasks.map((t) => [t.id, t]));
  const courseMap = new Map(courses.map((c) => [c.id, c]));
  const targetIdSet = targetTaskIds ? new Set(targetTaskIds) : null;

  // Keep locked, completed, and confirmed blocks as fixed occupancy.
  // Drop draft / needs_review blocks belonging to target tasks (or all draft/needs_review if no targetTaskIds).
  const keptBlocks: Block[] = [];
  for (const b of existingBlocks) {
    const task = taskMap.get(b.taskId);
    if (task?.status === 'abandoned') continue;
    const isFixedStatus =
      b.status === 'locked' || b.status === 'completed' || b.status === 'confirmed';
    if (isFixedStatus) {
      keptBlocks.push({ ...b });
    } else if (targetIdSet && !targetIdSet.has(b.taskId)) {
      keptBlocks.push({ ...b });
    }
  }

  // Track already-covered minutes per task from keptBlocks
  const keptMinutesByTask = new Map<string, number>();
  const keptCountByTask = new Map<string, number>();
  for (const b of keptBlocks) {
    const dur = minutesBetween(b.startTime, b.endTime);
    if (dur > 0) {
      keptMinutesByTask.set(b.taskId, (keptMinutesByTask.get(b.taskId) ?? 0) + dur);
      keptCountByTask.set(b.taskId, (keptCountByTask.get(b.taskId) ?? 0) + 1);
    }
  }

  const effectiveDailyCap = getEffectiveMaxDailyMinutes(constraints);
  const dailyStartMin = timeStrToMinutes(constraints.dailyStartTime);
  const dailyEndMin = timeStrToMinutes(constraints.dailyEndTime);
  const dayNightBoundaryMin = timeStrToMinutes(constraints.dayNightBoundary || '18:00');

  // Filter tasks to schedule & compute effective priorities (FR-406)
  const taskItems: TaskPlanItem[] = [];
  const infeasible: InfeasibleTaskReport[] = [];

  for (const task of tasks) {
    if (targetIdSet && !targetIdSet.has(task.id)) continue;
    if (task.isContainer) continue;
    if (task.status === 'completed' || task.status === 'abandoned') continue;

    const keptMin = keptMinutesByTask.get(task.id) ?? 0;
    const keptCount = keptCountByTask.get(task.id) ?? 0;
    const remainingMinutes = Math.round(task.estimatedMinutes - keptMin);
    if (remainingMinutes <= 0) continue;

    // FR-406: Exam boost within 7 days of exam (does NOT mutate task.priority)
    let effectivePriority: TaskPriority = task.priority;
    let examBoosted = false;
    if (constraints.enableExamBoost && task.source === 'study' && task.courseId) {
      const profile = studyProfiles[task.courseId];
      if (profile?.examDate) {
        const daysToExam = diffDays(now, parseLocalDate(profile.examDate));
        if (daysToExam >= 0 && daysToExam <= 7) {
          effectivePriority = 'high';
          examBoosted = true;
        }
      }
    }

    const deadlineMs = task.deadline ? parseLocalDateTime(task.deadline).getTime() : null;
    const capMax = Math.min(constraints.maxBlockMinutes, effectiveDailyCap);
    const estChunks =
      task.splittable && capMax > 0
        ? Math.max(1, Math.ceil(remainingMinutes / Math.max(constraints.minBlockMinutes, Math.min(capMax, 60))))
        : 1;

    taskItems.push({
      task,
      effectivePriority,
      examBoosted,
      remainingMinutes,
      keptBlockCount: keptCount,
      deadlineMs,
      estimatedChunks: estChunks,
    });
  }

  // Compute scheduling horizon end date (Q7)
  const endOfCurrentWeek = addDays(getWeekMonday(now), 6);
  let horizonEnd = addDays(startDay, Math.max(1, horizonDays));
  if (endOfCurrentWeek.getTime() > horizonEnd.getTime()) {
    horizonEnd = endOfCurrentWeek;
  }
  for (const item of taskItems) {
    if (item.deadlineMs !== null) {
      const dlDay = startOfLocalDay(new Date(item.deadlineMs));
      if (dlDay.getTime() > horizonEnd.getTime()) {
        horizonEnd = dlDay;
      }
    }
  }
  for (const profile of Object.values(studyProfiles)) {
    if (profile.enabled && profile.examDate) {
      const examDay = parseLocalDate(profile.examDate);
      if (examDay.getTime() > horizonEnd.getTime()) {
        horizonEnd = examDay;
      }
    }
  }
  const maxAllowedHorizon = addDays(startDay, Math.max(MAX_HORIZON_DAYS, horizonDays));
  if (horizonEnd.getTime() > maxAllowedHorizon.getTime()) {
    horizonEnd = maxAllowedHorizon;
  }

  // Expand fixed occupancy intervals across [startDay, horizonEnd]
  const totalDaysCount = Math.max(1, diffDays(startDay, horizonEnd) + 1);
  const courseIntervals = expandCourseSlotsToIntervals(
    courseSlots,
    courses,
    settings,
    startDay,
    horizonEnd
  );
  const unavailableIntervals = expandUnavailableToIntervals(
    constraints.unavailableSlots,
    startDay,
    horizonEnd
  );
  const fixedEventIntervals = expandFixedEventsToIntervals(fixedEvents);

  // Build per-day availability structures
  const days: DaySlotState[] = [];
  const dayByDateStr = new Map<string, DaySlotState>();
  for (let i = 0; i < totalDaysCount; i++) {
    const date = addDays(startDay, i);
    const dateStr = formatLocalDate(date);
    const state: DaySlotState = {
      dayIndex: i,
      date,
      dateStr,
      fixedBusy: [],
      blocks: [],
      scheduledMinutes: 0,
      cachedFreeIntervals: null,
    };
    days.push(state);
    dayByDateStr.set(dateStr, state);
  }

  const addBusyToDays = (start: Date, end: Date) => {
    const startIdx = Math.max(0, diffDays(startDay, start));
    const endIdx = Math.min(totalDaysCount - 1, diffDays(startDay, end));
    for (let idx = startIdx; idx <= endIdx; idx++) {
      const day = days[idx];
      const dayStartMs = day.date.getTime();
      const dayEndMs = addDays(day.date, 1).getTime();
      const clipStart = Math.max(start.getTime(), dayStartMs);
      const clipEnd = Math.min(end.getTime(), dayEndMs);
      if (clipEnd > clipStart) {
        const sMin = Math.floor((clipStart - dayStartMs) / 60_000);
        const eMin = Math.ceil((clipEnd - dayStartMs) / 60_000);
        if (eMin > sMin) {
          day.fixedBusy.push({ start: sMin, end: eMin });
        }
      }
    }
  };

  for (const ci of courseIntervals) addBusyToDays(ci.start, ci.end);
  for (const ui of unavailableIntervals) addBusyToDays(ui.start, ui.end);
  for (const fe of fixedEventIntervals) addBusyToDays(fe.start, fe.end);

  for (const day of days) {
    day.fixedBusy = mergeIntervals(day.fixedBusy);
  }

  // Populate keptBlocks onto day states
  for (const b of keptBlocks) {
    const start = parseLocalDateTime(b.startTime);
    const end = parseLocalDateTime(b.endTime);
    const dateStr = formatLocalDate(start);
    const day = dayByDateStr.get(dateStr);
    if (!day) continue;
    const dur = minutesBetween(start, end);
    const startMin = start.getHours() * 60 + start.getMinutes();
    const endMin = startMin + dur;
    const task = taskMap.get(b.taskId);
    day.blocks.push({
      startMin,
      endMin,
      taskId: b.taskId,
      courseId: task?.courseId,
      isStudy: task?.source === 'study',
    });
    day.scheduledMinutes += dur;
    day.cachedFreeIntervals = null;
  }

  // Sort tasks: nearer deadline first (no-deadline last, Q9), higher effective priority first,
  // splittable with more chunks first, deterministic id tie-break.
  taskItems.sort((a, b) => {
    const aHasDl = a.deadlineMs !== null;
    const bHasDl = b.deadlineMs !== null;
    if (aHasDl !== bHasDl) return aHasDl ? -1 : 1;
    if (aHasDl && bHasDl && a.deadlineMs !== b.deadlineMs) {
      return a.deadlineMs! - b.deadlineMs!;
    }
    const pDiff = PRIORITY_RANK[b.effectivePriority] - PRIORITY_RANK[a.effectivePriority];
    if (pDiff !== 0) return pDiff;
    if (a.task.splittable !== b.task.splittable) return a.task.splittable ? -1 : 1;
    if (b.estimatedChunks !== a.estimatedChunks) return b.estimatedChunks - a.estimatedChunks;
    if (b.remainingMinutes !== a.remainingMinutes) return b.remainingMinutes - a.remainingMinutes;
    return a.task.id.localeCompare(b.task.id);
  });

  // Track existing IDs to guarantee uniqueness
  const usedBlockIds = new Set(keptBlocks.map((b) => b.id));
  const newlyPlacedBlocks: Block[] = [];

  for (const item of taskItems) {
    const { task, effectivePriority, examBoosted, remainingMinutes, keptBlockCount } = item;
    const deadlineDate = task.deadline ? parseLocalDateTime(task.deadline) : null;
    const deadlineDayIndex = deadlineDate
      ? diffDays(startDay, startOfLocalDay(deadlineDate))
      : null;

    // Pre-checks for immediate infeasibility
    if (deadlineDate && deadlineDate.getTime() <= now.getTime()) {
      infeasible.push({
        taskId: task.id,
        taskTitle: task.title,
        requiredMinutes: remainingMinutes,
        availableMinutes: 0,
        reason: '任务截止时间已过，无法在截止前安排',
        suggestions: ['延后任务截止时间', '放弃该任务'],
      });
      continue;
    }

    if (!task.splittable && keptBlockCount > 0) {
      infeasible.push({
        taskId: task.id,
        taskTitle: task.title,
        requiredMinutes: remainingMinutes,
        availableMinutes: 0,
        reason: '不可拆分任务已有部分排程块，无法拆块补足剩余时长',
        suggestions: ['勾选「可拆分」', '解锁已有块后重新排程'],
      });
      continue;
    }

    if (!task.splittable && remainingMinutes > constraints.maxBlockMinutes) {
      const availableMinutes = estimateAvailableMinutesForTask(
        days,
        task,
        constraints,
        effectiveDailyCap,
        dailyStartMin,
        dailyEndMin,
        dayNightBoundaryMin,
        effectiveNow,
        effectiveNowDayStr,
        deadlineDate
      );
      infeasible.push({
        taskId: task.id,
        taskTitle: task.title,
        requiredMinutes: remainingMinutes,
        availableMinutes,
        reason: `不可拆分任务预计时长（${remainingMinutes} 分钟）超过单块最长时长限制（${constraints.maxBlockMinutes} 分钟）`,
        suggestions: ['勾选「可拆分」或调大单块最长时长', '将任务拆分为多个子任务'],
      });
      continue;
    }

    if (effectiveDailyCap <= 0) {
      infeasible.push({
        taskId: task.id,
        taskTitle: task.title,
        requiredMinutes: remainingMinutes,
        availableMinutes: 0,
        reason: '每日有效可用上限（扣除缓冲后）为 0 分钟，无法安排任何任务',
        suggestions: ['提高每日最长可用时长', '降低每日缓冲比例'],
      });
      continue;
    }

    if (!task.splittable && remainingMinutes > effectiveDailyCap) {
      const availableMinutes = estimateAvailableMinutesForTask(
        days,
        task,
        constraints,
        effectiveDailyCap,
        dailyStartMin,
        dailyEndMin,
        dayNightBoundaryMin,
        effectiveNow,
        effectiveNowDayStr,
        deadlineDate
      );
      infeasible.push({
        taskId: task.id,
        taskTitle: task.title,
        requiredMinutes: remainingMinutes,
        availableMinutes,
        reason: `不可拆分任务时长（${remainingMinutes} 分钟）超过每日有效可用上限（${effectiveDailyCap} 分钟）`,
        suggestions: ['勾选「可拆分」', '提高每日最长可用时长', '降低每日缓冲比例'],
      });
      continue;
    }

    const capMax = Math.min(constraints.maxBlockMinutes, effectiveDailyCap);
    const chunkPlans = task.splittable
      ? generateChunkPlans(remainingMinutes, constraints.minBlockMinutes, capMax, gran)
      : [[remainingMinutes]];

    let placedForTask: Array<{
      placement: CandidatePlacement;
      durationMin: number;
    }> | null = null;

    // Try each balanced chunk plan; rollback immediately if any chunk fails
    for (const plan of chunkPlans) {
      const tentative: Array<{
        placement: CandidatePlacement;
        durationMin: number;
        occupied: DayOccupiedBlock;
      }> = [];
      let allFit = true;

      for (const dur of plan) {
        const best = findBestPlacementForChunk({
          days,
          durationMin: dur,
          task,
          effectivePriority,
          constraints,
          effectiveDailyCap,
          dailyStartMin,
          dailyEndMin,
          dayNightBoundaryMin,
          effectiveNow,
          effectiveNowDayStr,
          deadlineDate,
          deadlineDayIndex,
        });
        if (!best) {
          allFit = false;
          break;
        }
        const occupied: DayOccupiedBlock = {
          startMin: best.startMin,
          endMin: best.endMin,
          taskId: task.id,
          courseId: task.courseId,
          isStudy: task.source === 'study',
        };
        const targetDay = days[best.dayIndex];
        targetDay.blocks.push(occupied);
        targetDay.scheduledMinutes += dur;
        targetDay.cachedFreeIntervals = null;
        tentative.push({ placement: best, durationMin: dur, occupied });
      }

      if (allFit) {
        placedForTask = tentative.map(({ placement, durationMin }) => ({
          placement,
          durationMin,
        }));
        break;
      } else {
        // Rollback tentative placements for this failed attempt
        for (let k = tentative.length - 1; k >= 0; k--) {
          const t = tentative[k];
          const day = days[t.placement.dayIndex];
          const idx = day.blocks.lastIndexOf(t.occupied);
          if (idx >= 0) {
            day.blocks.splice(idx, 1);
            day.cachedFreeIntervals = null;
          }
          day.scheduledMinutes -= t.durationMin;
        }
      }
    }

    // Variable-size greedy fallback for splittable tasks when uniform plans failed
    if (!placedForTask && task.splittable && capMax >= constraints.minBlockMinutes) {
      const tentative: Array<{
        placement: CandidatePlacement;
        durationMin: number;
        occupied: DayOccupiedBlock;
      }> = [];
      let rem = remainingMinutes;
      let success = true;

      while (rem > 0) {
        const candidateDurs: number[] = [];
        if (rem <= capMax && (rem >= constraints.minBlockMinutes || tentative.length === 0)) {
          candidateDurs.push(rem);
        }
        // Build descending valid chunk sizes such that remaining after chunk is either 0 or >= minBlockMinutes
        const maxTry = Math.min(capMax, rem);
        const startTry = floorToStep(maxTry, gran);
        for (let d = startTry; d >= constraints.minBlockMinutes; d -= gran) {
          if (d > capMax || d > rem) continue;
          const afterRem = rem - d;
          if (afterRem === 0 || afterRem >= constraints.minBlockMinutes) {
            if (!candidateDurs.includes(d)) candidateDurs.push(d);
          }
        }
        if (
          constraints.minBlockMinutes <= maxTry &&
          (rem - constraints.minBlockMinutes === 0 ||
            rem - constraints.minBlockMinutes >= constraints.minBlockMinutes) &&
          !candidateDurs.includes(constraints.minBlockMinutes)
        ) {
          candidateDurs.push(constraints.minBlockMinutes);
        }

        let chosen: { placement: CandidatePlacement; dur: number } | null = null;
        for (const dur of candidateDurs) {
          const best = findBestPlacementForChunk({
            days,
            durationMin: dur,
            task,
            effectivePriority,
            constraints,
            effectiveDailyCap,
            dailyStartMin,
            dailyEndMin,
            dayNightBoundaryMin,
            effectiveNow,
            effectiveNowDayStr,
            deadlineDate,
            deadlineDayIndex,
          });
          if (best) {
            chosen = { placement: best, dur };
            break;
          }
        }

        if (!chosen) {
          success = false;
          break;
        }

        const occupied: DayOccupiedBlock = {
          startMin: chosen.placement.startMin,
          endMin: chosen.placement.endMin,
          taskId: task.id,
          courseId: task.courseId,
          isStudy: task.source === 'study',
        };
        const targetDay = days[chosen.placement.dayIndex];
        targetDay.blocks.push(occupied);
        targetDay.scheduledMinutes += chosen.dur;
        targetDay.cachedFreeIntervals = null;
        tentative.push({
          placement: chosen.placement,
          durationMin: chosen.dur,
          occupied,
        });
        rem -= chosen.dur;
      }

      if (success && rem === 0) {
        placedForTask = tentative.map(({ placement, durationMin }) => ({
          placement,
          durationMin,
        }));
      } else {
        for (let k = tentative.length - 1; k >= 0; k--) {
          const t = tentative[k];
          const day = days[t.placement.dayIndex];
          const idx = day.blocks.lastIndexOf(t.occupied);
          if (idx >= 0) {
            day.blocks.splice(idx, 1);
            day.cachedFreeIntervals = null;
          }
          day.scheduledMinutes -= t.durationMin;
        }
      }
    }

    if (!placedForTask) {
      const availableMinutes = estimateAvailableMinutesForTask(
        days,
        task,
        constraints,
        effectiveDailyCap,
        dailyStartMin,
        dailyEndMin,
        dayNightBoundaryMin,
        effectiveNow,
        effectiveNowDayStr,
        deadlineDate
      );
      const reason =
        availableMinutes < remainingMinutes
          ? `${task.deadline ? '截止前' : '排程窗口内'}剩余可用空档约 ${formatHours(availableMinutes)}，但任务需要 ${formatHours(remainingMinutes)}`
          : `空档过于碎片化或受单块时长约束限制，虽累计有约 ${formatHours(availableMinutes)}，仍无法完整排入 ${formatHours(remainingMinutes)}`;

      infeasible.push({
        taskId: task.id,
        taskTitle: task.title,
        requiredMinutes: remainingMinutes,
        availableMinutes,
        reason,
        suggestions: buildSuggestions(task, constraints, availableMinutes, remainingMinutes),
      });
      continue;
    }

    // Materialize placed chunks into Block entities with deterministic IDs and rule-generated reasons
    placedForTask.sort(
      (a, b) =>
        a.placement.dayIndex - b.placement.dayIndex ||
        a.placement.startMin - b.placement.startMin
    );

    const course = task.courseId ? courseMap.get(task.courseId) : undefined;
    for (let idx = 0; idx < placedForTask.length; idx++) {
      const { placement, durationMin } = placedForTask[idx];
      const dayDate = days[placement.dayIndex].date;
      const blockStart = addMinutes(dayDate, placement.startMin);
      const blockEnd = addMinutes(dayDate, placement.startMin + durationMin);
      const startTime = formatLocalDateTime(blockStart);
      const endTime = formatLocalDateTime(blockEnd);

      const { reasonText, reasonFactors } = generateBlockReason({
        task,
        blockStart,
        blockEnd,
        course,
        effectivePriority,
        examBoosted,
        scoreBreakdown: placement.scoreBreakdown,
        now,
      });

      let blockId = `blk-${task.id}-${placement.dayIndex}-${placement.startMin}`;
      let suffix = 1;
      while (usedBlockIds.has(blockId)) {
        blockId = `blk-${task.id}-${placement.dayIndex}-${placement.startMin}-${suffix++}`;
      }
      usedBlockIds.add(blockId);

      newlyPlacedBlocks.push({
        id: blockId,
        taskId: task.id,
        startTime,
        endTime,
        status: 'draft',
        reasonText,
        reasonFactors,
        userMoved: false,
      });
    }
  }

  const finalBlocks = [...keptBlocks, ...newlyPlacedBlocks].sort((a, b) =>
    a.startTime.localeCompare(b.startTime) || a.id.localeCompare(b.id)
  );

  // NFR-6: Independent post-solve verification
  const validation = validateSchedule({
    blocks: finalBlocks,
    tasks,
    courses,
    courseSlots,
    fixedEvents,
    settings,
    constraints,
    now,
    checkPastForDraftsOnly: true,
  });

  return {
    blocks: finalBlocks,
    infeasible,
    validation,
  };
}
