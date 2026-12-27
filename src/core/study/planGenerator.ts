/**
 * Macro study review block generator (M4).
 * Implements FR-405 and Q10.
 *
 * Pure module: zero DOM, zero network, deterministic given `now`.
 */

import type {
  Constraints,
  Course,
  Settings,
  StudyBlockType,
  StudyProfile,
  Task,
} from '../types';
import {
  addDays,
  combineDateAndTime,
  diffDays,
  formatLocalDateTime,
  getWeekMonday,
  getWeekNumberForDate,
  parseLocalDate,
} from '../dateUtils';

const DEFAULT_STUDY_BLOCK_MINUTES = 60;
const DEFAULT_WEEKS_BEFORE_EXAM = 4;
const NO_EXAM_WEEKS_HORIZON = 4;
const SPRINT_WINDOW_DAYS = 7;

export const STUDY_BLOCK_TYPE_LABELS: Record<StudyBlockType, string> = {
  preview: '预习',
  review: '复习',
  homework: '作业',
  sprint: '冲刺',
};

export interface GenerateStudyTasksParams {
  course: Course;
  profile: StudyProfile;
  remainingMinutes: number;
  existingTasks: Task[];
  constraints: Constraints;
  settings: Settings;
  now?: Date;
}

export interface GenerateStudyTasksResult {
  tasksToCreate: Task[];
  taskIdsToReplace: string[];
}

/**
 * Compute default study block duration clamped to [minBlockMinutes, maxBlockMinutes].
 */
function resolveBlockDuration(constraints: Constraints): number {
  const minBlock = Math.max(15, Math.round(constraints.minBlockMinutes));
  const maxBlock = Math.max(minBlock, Math.round(constraints.maxBlockMinutes));
  return Math.min(Math.max(DEFAULT_STUDY_BLOCK_MINUTES, minBlock), maxBlock);
}

/**
 * Partition `remainingMinutes` into per-block durations whose sum equals `remainingMinutes`.
 */
function partitionMinutesIntoBlocks(
  remainingMinutes: number,
  blockDuration: number,
  constraints: Constraints
): number[] {
  const total = Math.max(0, Math.round(remainingMinutes));
  if (total === 0) {
    return [];
  }

  const minBlock = Math.max(15, Math.round(constraints.minBlockMinutes));
  const maxBlock = Math.max(minBlock, Math.round(constraints.maxBlockMinutes));

  const fullCount = Math.floor(total / blockDuration);
  const remainder = total - fullCount * blockDuration;

  if (fullCount === 0) {
    return [total];
  }

  const durations = Array<number>(fullCount).fill(blockDuration);
  if (remainder > 0) {
    if (remainder >= minBlock) {
      durations.push(remainder);
    } else if (blockDuration + remainder <= maxBlock) {
      durations[durations.length - 1] += remainder;
    } else {
      durations.push(remainder);
    }
  }
  return durations;
}

/**
 * Build progressive weekly block counts ramping from 1 up to `maxWeeklyBlocks`,
 * then adjust to match `totalBlocks`:
 * - If over: trim starting from the furthest week (index 0).
 * - If under: add starting from the closest weeks (index numWeeks - 1 downwards),
 *   respecting `maxWeeklyBlocks` first, then overflowing round-robin on closest weeks.
 */
function computeWeeklyBlockCounts(
  numWeeks: number,
  maxWeeklyBlocks: number,
  totalBlocks: number
): number[] {
  if (numWeeks <= 0 || totalBlocks <= 0) {
    return Array<number>(Math.max(0, numWeeks)).fill(0);
  }

  const cap = Math.max(1, Math.round(maxWeeklyBlocks));
  const counts: number[] = [];

  if (numWeeks === 1) {
    counts.push(Math.min(cap, totalBlocks));
  } else {
    for (let i = 0; i < numWeeks; i++) {
      const k = Math.round(1 + ((cap - 1) * i) / (numWeeks - 1));
      counts.push(Math.max(1, Math.min(cap, k)));
    }
  }

  let currentSum = counts.reduce((sum, c) => sum + c, 0);

  // Trim from furthest week (index 0) upward if over target
  while (currentSum > totalBlocks) {
    let trimmed = false;
    for (let i = 0; i < numWeeks && currentSum > totalBlocks; i++) {
      if (counts[i] > 0) {
        counts[i] -= 1;
        currentSum -= 1;
        trimmed = true;
        break;
      }
    }
    if (!trimmed) {
      break;
    }
  }

  // Add to closest weeks first while respecting maxWeeklyBlocks
  while (currentSum < totalBlocks) {
    let addedUnderCap = false;
    for (let i = numWeeks - 1; i >= 0 && currentSum < totalBlocks; i--) {
      if (counts[i] < cap) {
        counts[i] += 1;
        currentSum += 1;
        addedUnderCap = true;
      }
    }
    if (!addedUnderCap) {
      break;
    }
  }

  // If still short after all weeks reached maxWeeklyBlocks, add to closest weeks (Q10)
  while (currentSum < totalBlocks) {
    for (let i = numWeeks - 1; i >= 0 && currentSum < totalBlocks; i--) {
      counts[i] += 1;
      currentSum += 1;
    }
  }

  return counts;
}

/**
 * Format study task title per FR-405: `${course.name} · ${typeLabel}`.
 */
export function formatStudyTaskTitle(
  courseName: string,
  studyBlockType: StudyBlockType
): string {
  return `${courseName} · ${STUDY_BLOCK_TYPE_LABELS[studyBlockType]}`;
}

/**
 * FR-405 & Q10: Generate macro study tasks for a course, returning both newly created tasks
 * and IDs of existing uncompleted study tasks for this course that should be replaced.
 */
export function generateStudyTasksForCourse(
  params: GenerateStudyTasksParams
): GenerateStudyTasksResult {
  const {
    course,
    profile,
    remainingMinutes,
    existingTasks,
    constraints,
    settings,
    now = new Date(),
  } = params;

  // Q10: Replace existing uncompleted study tasks for this course to prevent duplicates.
  const taskIdsToReplace = existingTasks
    .filter(
      (task) =>
        task.courseId === course.id &&
        task.source === 'study' &&
        task.status !== 'completed'
    )
    .map((task) => task.id);

  const blockDuration = resolveBlockDuration(constraints);
  const today = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    0,
    0,
    0,
    0
  );
  const idPrefix = `study-${course.id}-${now.getTime().toString(36)}`;
  const tasksToCreate: Task[] = [];

  const examDateStr = profile.examDate ? profile.examDate.trim() : null;

  // Case 1: No exam date -> 1 block/week ('review', blockDuration) for the next 4 weeks.
  if (!examDateStr) {
    const currentWeekMonday = getWeekMonday(today);
    for (let w = 0; w < NO_EXAM_WEEKS_HORIZON; w++) {
      const weekMonday = addDays(currentWeekMonday, w * 7);
      const weekSunday = addDays(weekMonday, 6);
      const deadline = formatLocalDateTime(
        combineDateAndTime(weekSunday, '23:59')
      );
      const targetWeek = getWeekNumberForDate(
        weekMonday,
        settings.termStartDate
      );
      const studyBlockType: StudyBlockType = 'review';

      tasksToCreate.push({
        id: `${idPrefix}-w${w + 1}-b1`,
        title: formatStudyTaskTitle(course.name, studyBlockType),
        courseId: course.id,
        deadline,
        estimatedMinutes: blockDuration,
        splittable: false,
        priority: 'medium',
        timePreference: 'any',
        notes: '',
        status: 'pending',
        source: 'study',
        parentTaskId: null,
        isContainer: false,
        actualMinutes: null,
        studyBlockType,
        targetWeek,
      });
    }

    return { tasksToCreate, taskIdsToReplace };
  }

  // Case 2: With exam date
  const roundedRemaining = Math.max(0, Math.round(remainingMinutes));
  if (roundedRemaining === 0) {
    return { tasksToCreate: [], taskIdsToReplace };
  }

  const examDay = parseLocalDate(examDateStr);
  const daysUntilExam = diffDays(today, examDay);
  if (daysUntilExam <= 0) {
    return { tasksToCreate: [], taskIdsToReplace };
  }

  const blockDurations = partitionMinutesIntoBlocks(
    roundedRemaining,
    blockDuration,
    constraints
  );
  if (blockDurations.length === 0) {
    return { tasksToCreate: [], taskIdsToReplace };
  }

  const requestedWeeks =
    Number.isFinite(profile.weeksBeforeExam) && profile.weeksBeforeExam > 0
      ? Math.round(profile.weeksBeforeExam)
      : DEFAULT_WEEKS_BEFORE_EXAM;
  const maxAvailableWeeks = Math.max(1, Math.ceil(daysUntilExam / 7));
  const numWeeks = Math.min(requestedWeeks, maxAvailableWeeks);

  const weeklyCounts = computeWeeklyBlockCounts(
    numWeeks,
    profile.maxWeeklyBlocks,
    blockDurations.length
  );

  let durationCursor = 0;
  for (let i = 0; i < numWeeks; i++) {
    const count = weeklyCounts[i];
    if (count <= 0) {
      continue;
    }

    // Bucket `i = 0` is furthest from exam; `i = numWeeks - 1` is the final 7 days before exam.
    const weeksRemaining = numWeeks - i;
    const rawBucketStart = addDays(examDay, -weeksRemaining * 7);
    const bucketStartDay =
      diffDays(today, rawBucketStart) > 0 ? rawBucketStart : today;
    const bucketEndDay = addDays(examDay, -(weeksRemaining - 1) * 7 - 1);

    // FR-405 ④: 'sprint' ONLY when this week's blocks fall strictly within 7 days before examDate.
    const isWithinSprintWindow =
      diffDays(bucketStartDay, examDay) <= SPRINT_WINDOW_DAYS &&
      diffDays(bucketEndDay, examDay) >= 1;

    let studyBlockType: StudyBlockType;
    if (isWithinSprintWindow) {
      studyBlockType = 'sprint';
    } else if (i === 0 && numWeeks >= 3) {
      studyBlockType = 'preview';
    } else {
      studyBlockType = 'review';
    }

    const deadline = formatLocalDateTime(
      combineDateAndTime(bucketEndDay, '23:59')
    );
    const targetWeek = getWeekNumberForDate(
      bucketEndDay,
      settings.termStartDate
    );

    for (let j = 0; j < count; j++) {
      const estimatedMinutes = blockDurations[durationCursor] ?? blockDuration;
      durationCursor += 1;

      tasksToCreate.push({
        id: `${idPrefix}-w${i + 1}-b${j + 1}`,
        title: formatStudyTaskTitle(course.name, studyBlockType),
        courseId: course.id,
        deadline,
        estimatedMinutes,
        splittable: false,
        priority: 'medium',
        timePreference: 'any',
        notes: '',
        status: 'pending',
        source: 'study',
        parentTaskId: null,
        isContainer: false,
        actualMinutes: null,
        studyBlockType,
        targetWeek,
      });
    }
  }

  return { tasksToCreate, taskIdsToReplace };
}
