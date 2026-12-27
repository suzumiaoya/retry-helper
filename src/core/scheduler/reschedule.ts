/**
 * Conflict detection, minimal-disturbance local reschedule, and full-week reschedule (FR-310, AC-05).
 * Pure functions — zero DOM, zero network.
 */

import {
  addDays,
  formatLocalDate,
  getWeekMonday,
  minutesBetween,
  parseLocalDateTime,
} from '../dateUtils';
import type {
  Block,
  Constraints,
  Course,
  CourseSlot,
  FixedEvent,
  MovedBlockDiff,
  RescheduleDiff,
  ScheduleResult,
  Settings,
  StudyProfile,
  Task,
  TaskPriority,
} from '../types';
import { solveSchedule } from './solver';
import { getEffectiveMaxDailyMinutes, validateSchedule } from './validator';

export interface FindConflictingBlocksParams {
  blocks: Block[];
  tasks: Task[];
  courses: Course[];
  courseSlots: CourseSlot[];
  fixedEvents: FixedEvent[];
  settings: Settings;
  constraints: Constraints;
  now?: Date;
}

export interface LocalRescheduleParams extends FindConflictingBlocksParams {
  studyProfiles: Record<string, StudyProfile>;
  horizonDays?: number;
  /** Optional explicit conflicting block IDs; if omitted, detected automatically */
  conflictingBlockIds?: string[];
}

export interface FullWeekRescheduleParams extends LocalRescheduleParams {
  weekStartDate: Date;
}

export interface RescheduleOutput {
  result: ScheduleResult;
  diff: RescheduleDiff;
}

const PRIORITY_RANK: Record<TaskPriority, number> = {
  high: 3,
  medium: 2,
  low: 1,
};

function isProtectedBlock(block: Block): boolean {
  return block.status === 'locked' || block.status === 'completed';
}

/**
 * Identify non-locked, non-completed blocks that violate current constraints or events.
 * Locked and completed blocks are never included in the returned IDs.
 */
export function findConflictingBlockIds(params: FindConflictingBlocksParams): string[] {
  const { blocks, tasks, constraints } = params;
  const blockMap = new Map(blocks.map((b) => [b.id, b]));
  const taskMap = new Map(tasks.map((t) => [t.id, t]));

  const validation = validateSchedule({
    ...params,
    checkPastForDraftsOnly: true,
  });

  if (validation.valid) {
    return [];
  }

  const conflictSet = new Set<string>();
  const exceededDates = new Set<string>();

  for (const v of validation.violations) {
    switch (v.code) {
      case 'OCCUPIES_COURSE':
      case 'OCCUPIES_FIXED_EVENT':
      case 'OCCUPIES_UNAVAILABLE':
      case 'OUTSIDE_DAILY_WINDOW':
      case 'EXCEEDS_DEADLINE':
      case 'INVALID_DURATION':
      case 'TIME_PREFERENCE_VIOLATION':
      case 'IN_THE_PAST':
      case 'INVALID_TIME_RANGE':
      case 'GRANULARITY_MISMATCH': {
        if (v.blockId) {
          const blk = blockMap.get(v.blockId);
          if (blk && !isProtectedBlock(blk)) {
            conflictSet.add(blk.id);
          }
        }
        break;
      }

      case 'BLOCK_OVERLAP':
      case 'BREAK_VIOLATION': {
        const a = v.blockId ? blockMap.get(v.blockId) : undefined;
        const b = v.relatedBlockId ? blockMap.get(v.relatedBlockId) : undefined;
        if (a && b) {
          const aProtected = isProtectedBlock(a);
          const bProtected = isProtectedBlock(b);
          if (aProtected && !bProtected) {
            conflictSet.add(b.id);
          } else if (!aProtected && bProtected) {
            conflictSet.add(a.id);
          } else if (!aProtected && !bProtected) {
            // Move only the later block to minimize disturbance
            const later = a.startTime >= b.startTime ? a : b;
            conflictSet.add(later.id);
          }
        } else if (a && !isProtectedBlock(a)) {
          conflictSet.add(a.id);
        }
        break;
      }

      case 'EXCEEDS_DAILY_CAP': {
        if (v.date) exceededDates.add(v.date);
        break;
      }

      case 'UNSPLITTABLE_SPLIT':
      case 'TASK_DURATION_MISMATCH': {
        if (v.taskId) {
          for (const b of blocks) {
            if (b.taskId === v.taskId && !isProtectedBlock(b)) {
              conflictSet.add(b.id);
            }
          }
        }
        break;
      }
    }
  }

  // Resolve daily cap overflows by evicting the minimum set of unlocked blocks on each affected day
  if (exceededDates.size > 0) {
    const effectiveCap = getEffectiveMaxDailyMinutes(constraints);
    for (const dateStr of exceededDates) {
      const dayBlocks = blocks.filter((b) => {
        if (conflictSet.has(b.id)) return false;
        const task = taskMap.get(b.taskId);
        if (task?.status === 'abandoned') return false;
        try {
          return formatLocalDate(parseLocalDateTime(b.startTime)) === dateStr;
        } catch {
          return false;
        }
      });

      let daySum = dayBlocks.reduce(
        (sum, b) => sum + Math.max(0, minutesBetween(b.startTime, b.endTime)),
        0
      );
      if (daySum <= effectiveCap) continue;

      // Sort eviction candidates: lower priority first, later/no deadline first, latest start time first
      const evictable = dayBlocks
        .filter((b) => !isProtectedBlock(b))
        .sort((a, b) => {
          const ta = taskMap.get(a.taskId);
          const tb = taskMap.get(b.taskId);
          const pa = ta ? PRIORITY_RANK[ta.priority] : 0;
          const pb = tb ? PRIORITY_RANK[tb.priority] : 0;
          if (pa !== pb) return pa - pb;

          const da = ta?.deadline ? parseLocalDateTime(ta.deadline).getTime() : Number.MAX_SAFE_INTEGER;
          const db = tb?.deadline ? parseLocalDateTime(tb.deadline).getTime() : Number.MAX_SAFE_INTEGER;
          if (da !== db) return db - da;

          return b.startTime.localeCompare(a.startTime);
        });

      for (const cand of evictable) {
        if (daySum <= effectiveCap) break;
        conflictSet.add(cand.id);
        daySum -= Math.max(0, minutesBetween(cand.startTime, cand.endTime));
      }
    }
  }

  return Array.from(conflictSet);
}

/**
 * Separately detect locked blocks that now conflict with updated events/constraints
 * (so the UI can display a warning without forcibly moving locked blocks).
 */
export function findLockedConflictingBlockIds(params: FindConflictingBlocksParams): string[] {
  const blockMap = new Map(params.blocks.map((b) => [b.id, b]));
  const validation = validateSchedule({
    ...params,
    checkPastForDraftsOnly: true,
  });
  const lockedConflicts = new Set<string>();
  for (const v of validation.violations) {
    for (const id of [v.blockId, v.relatedBlockId]) {
      if (!id) continue;
      const b = blockMap.get(id);
      if (b && b.status === 'locked') {
        lockedConflicts.add(id);
      }
    }
  }
  return Array.from(lockedConflicts);
}

/**
 * Shared diff builder for localReschedule and fullWeekReschedule.
 */
function executeRescheduleForBlocks(
  params: LocalRescheduleParams,
  displacedBlockIds: Set<string>
): RescheduleOutput {
  const { blocks, tasks } = params;
  const taskMap = new Map(tasks.map((t) => [t.id, t]));

  // Never displace locked or completed blocks
  const keptBlocks: Block[] = [];
  const displacedBlocks: Block[] = [];

  for (const b of blocks) {
    if (displacedBlockIds.has(b.id) && !isProtectedBlock(b)) {
      displacedBlocks.push({ ...b });
    } else {
      keptBlocks.push({ ...b });
    }
  }

  if (displacedBlocks.length === 0) {
    const validation = validateSchedule({
      blocks: keptBlocks,
      tasks: params.tasks,
      courses: params.courses,
      courseSlots: params.courseSlots,
      fixedEvents: params.fixedEvents,
      settings: params.settings,
      constraints: params.constraints,
      now: params.now,
      checkPastForDraftsOnly: true,
    });
    const result: ScheduleResult = {
      blocks: keptBlocks,
      infeasible: [],
      validation,
    };
    const diff: RescheduleDiff = {
      moved: [],
      unchanged: keptBlocks,
      removed: [],
      added: [],
      infeasible: [],
      proposedBlocks: keptBlocks,
      validation,
    };
    return { result, diff };
  }

  const affectedTaskIds = Array.from(new Set(displacedBlocks.map((b) => b.taskId)));
  const keptIdSet = new Set(keptBlocks.map((b) => b.id));

  const solved = solveSchedule({
    tasks: params.tasks,
    existingBlocks: keptBlocks,
    courses: params.courses,
    courseSlots: params.courseSlots,
    fixedEvents: params.fixedEvents,
    studyProfiles: params.studyProfiles,
    settings: params.settings,
    constraints: params.constraints,
    now: params.now,
    horizonDays: params.horizonDays,
    targetTaskIds: affectedTaskIds,
  });

  const newBlocks = solved.blocks.filter((b) => !keptIdSet.has(b.id));

  // Build exact diff grouped by taskId, preserving displaced block IDs when 1-to-1 matched
  const moved: MovedBlockDiff[] = [];
  const unchanged: Block[] = [...keptBlocks];
  const removed: Block[] = [];
  const added: Block[] = [];
  const finalizedNewBlocks: Block[] = [];

  const displacedByTask = new Map<string, Block[]>();
  for (const b of displacedBlocks) {
    const list = displacedByTask.get(b.taskId);
    if (list) list.push(b);
    else displacedByTask.set(b.taskId, [b]);
  }

  const newByTask = new Map<string, Block[]>();
  for (const b of newBlocks) {
    const list = newByTask.get(b.taskId);
    if (list) list.push(b);
    else newByTask.set(b.taskId, [b]);
  }

  for (const taskId of affectedTaskIds) {
    const oldList = (displacedByTask.get(taskId) ?? []).sort((a, b) =>
      a.startTime.localeCompare(b.startTime)
    );
    const newList = (newByTask.get(taskId) ?? []).sort((a, b) =>
      a.startTime.localeCompare(b.startTime)
    );

    const taskTitle = taskMap.get(taskId)?.title ?? '';
    const pairCount = Math.min(oldList.length, newList.length);

    for (let i = 0; i < pairCount; i++) {
      const oldB = oldList[i];
      const newB: Block = {
        ...newList[i],
        id: oldB.id,
      };
      finalizedNewBlocks.push(newB);

      if (oldB.startTime === newB.startTime && oldB.endTime === newB.endTime) {
        unchanged.push(newB);
      } else {
        moved.push({
          blockId: oldB.id,
          taskId,
          taskTitle,
          before: { startTime: oldB.startTime, endTime: oldB.endTime },
          after: { startTime: newB.startTime, endTime: newB.endTime },
        });
      }
    }

    for (let i = pairCount; i < oldList.length; i++) {
      removed.push(oldList[i]);
    }
    for (let i = pairCount; i < newList.length; i++) {
      added.push(newList[i]);
      finalizedNewBlocks.push(newList[i]);
    }
  }

  const proposedBlocks = [...keptBlocks, ...finalizedNewBlocks].sort(
    (a, b) => a.startTime.localeCompare(b.startTime) || a.id.localeCompare(b.id)
  );

  // Re-validate proposedBlocks (preserving exact IDs)
  const validation = validateSchedule({
    blocks: proposedBlocks,
    tasks: params.tasks,
    courses: params.courses,
    courseSlots: params.courseSlots,
    fixedEvents: params.fixedEvents,
    settings: params.settings,
    constraints: params.constraints,
    now: params.now,
    checkPastForDraftsOnly: true,
  });

  const result: ScheduleResult = {
    blocks: proposedBlocks,
    infeasible: solved.infeasible,
    validation,
  };

  const diff: RescheduleDiff = {
    moved,
    unchanged,
    removed,
    added,
    infeasible: solved.infeasible,
    proposedBlocks,
    validation,
  };

  return { result, diff };
}

/**
 * Minimal-disturbance local reschedule (FR-310, AC-05).
 * Keeps ALL locked, completed, and non-conflicting confirmed blocks strictly at their
 * original start/end times; ONLY re-solves tasks whose blocks became invalid.
 */
export function localReschedule(params: LocalRescheduleParams): RescheduleOutput {
  const conflictIds = new Set(
    params.conflictingBlockIds ?? findConflictingBlockIds(params)
  );
  return executeRescheduleForBlocks(params, conflictIds);
}

/**
 * Full-week reschedule (FR-310, Q7).
 * Keeps locked & completed blocks and blocks outside the target week fixed;
 * re-solves unlocked non-completed blocks falling within `[weekMonday, weekMonday + 7d)`.
 */
export function fullWeekReschedule(params: FullWeekRescheduleParams): RescheduleOutput {
  const weekStart = getWeekMonday(params.weekStartDate);
  const weekEnd = addDays(weekStart, 7);

  const displacedIds = new Set<string>();
  for (const b of params.blocks) {
    if (isProtectedBlock(b)) continue;
    const start = parseLocalDateTime(b.startTime);
    if (start.getTime() >= weekStart.getTime() && start.getTime() < weekEnd.getTime()) {
      displacedIds.add(b.id);
    }
  }

  return executeRescheduleForBlocks(params, displacedIds);
}
