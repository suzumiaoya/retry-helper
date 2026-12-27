/**
 * Pure rule-template reason generator for scheduled blocks (FR-308, NFR-5).
 * Deterministic, zero LLM calls, zero network, zero DOM.
 */

import {
  diffDays,
  getDayOfWeek,
  minutesBetween,
  parseLocalDateTime,
} from '../dateUtils';
import type { Course, DayOfWeek, Task, TaskPriority } from '../types';

export interface BlockReasonContext {
  task: Task;
  blockStart: Date;
  blockEnd: Date;
  course?: Course;
  effectivePriority: TaskPriority;
  examBoosted: boolean;
  scoreBreakdown: Record<string, number>;
  now: Date;
}

export interface GeneratedBlockReason {
  reasonText: string;
  reasonFactors: string[];
}

const WEEKDAY_LABELS: Record<DayOfWeek, string> = {
  1: '周一',
  2: '周二',
  3: '周三',
  4: '周四',
  5: '周五',
  6: '周六',
  7: '周日',
};

const PRIORITY_LABELS: Record<TaskPriority, string> = {
  high: '高优先级任务',
  medium: '中优先级任务',
  low: '低优先级任务',
};

function getTimeOfDayLabel(date: Date): string {
  const hour = date.getHours();
  if (hour < 12) return '上午';
  if (hour < 14) return '中午';
  if (hour < 18) return '下午';
  return '晚间';
}

/**
 * Generate a concise, clear Chinese explanation and structured factor tags
 * describing why a block was placed at `[blockStart, blockEnd]`.
 */
export function generateBlockReason(ctx: BlockReasonContext): GeneratedBlockReason {
  const {
    task,
    blockStart,
    blockEnd,
    course,
    effectivePriority,
    examBoosted,
    scoreBreakdown,
    now,
  } = ctx;

  const parts: string[] = [];
  const factors: string[] = [];

  // 1. Deadline proximity
  if (task.deadline) {
    const deadlineDate = parseLocalDateTime(task.deadline);
    const daysLeft = diffDays(now, deadlineDate);
    if (daysLeft <= 0) {
      parts.push('今日截止');
      factors.push('deadline_urgent');
    } else if (daysLeft <= 3) {
      parts.push(`距截止 ${daysLeft} 天`);
      factors.push('deadline_urgent');
    } else {
      parts.push(`距截止 ${daysLeft} 天`);
      factors.push('deadline_proximity');
    }
  } else {
    factors.push('no_deadline');
  }

  // 2. Exam boost & priority
  if (examBoosted) {
    const coursePrefix = course ? `《${course.name}》` : '';
    parts.push(`${coursePrefix}考前 7 天冲刺加权（高优先）`);
    factors.push('exam_boost');
    factors.push('priority_high');
  } else {
    parts.push(PRIORITY_LABELS[effectivePriority]);
    factors.push(`priority_${effectivePriority}`);
  }

  // 3. Time window & placement quality
  const weekday = WEEKDAY_LABELS[getDayOfWeek(blockStart)];
  const tod = getTimeOfDayLabel(blockStart);
  const durationMin = Math.round(minutesBetween(blockStart, blockEnd));

  const windowQualifiers: string[] = [];
  if (task.timePreference === 'day') {
    factors.push('time_preference_day');
    windowQualifiers.push('白天偏好时段');
  } else if (task.timePreference === 'night') {
    factors.push('time_preference_night');
    windowQualifiers.push('晚间偏好时段');
  }

  if ((scoreBreakdown.taskSpread ?? 0) > 0) {
    factors.push('spread_task_days');
  }
  if ((scoreBreakdown.courseSpread ?? 0) > 0) {
    factors.push('spread_course_days');
  }
  if ((scoreBreakdown.fragmentation ?? 0) >= 0) {
    factors.push('low_fragmentation');
  }
  if ((scoreBreakdown.earlyPlacement ?? 0) > 0) {
    factors.push('early_placement');
  }

  let slotDesc: string;
  if (windowQualifiers.length > 0) {
    slotDesc = `安排在${weekday}${tod}${windowQualifiers[0]}（${durationMin} 分钟）`;
  } else if ((scoreBreakdown.taskSpread ?? 0) > 0 && task.splittable) {
    slotDesc = `安排在${weekday}${tod}连续空档并跨天分散（${durationMin} 分钟）`;
  } else if ((scoreBreakdown.courseSpread ?? 0) > 0 && course) {
    slotDesc = `安排在${weekday}${tod}空档并分散《${course.name}》学习日（${durationMin} 分钟）`;
  } else {
    slotDesc = `安排在${weekday}${tod}连续空档（${durationMin} 分钟）`;
  }
  parts.push(slotDesc);

  return {
    reasonText: parts.join('，'),
    reasonFactors: Array.from(new Set(factors)),
  };
}
