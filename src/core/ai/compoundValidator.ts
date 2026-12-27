/**
 * Deterministic pure-function validators, grouping, and dependency-order helpers
 * for the Unified AI Copilot compound action system.
 * Pure TypeScript — zero DOM, zero network, zero runtime side effects.
 */

import {
  formatLocalDate,
  getDayOfWeek,
  getWeekMonday,
  minutesToTimeStr,
  parseLocalDate,
  timeStrToMinutes,
} from '../dateUtils';
import type {
  Constraints,
  ConstraintsPatch,
  DayOfWeek,
  PeriodItem,
  UnifiedAiAction,
} from '../types';

const WEEKDAY_CN: Record<DayOfWeek, string> = {
  1: '周一',
  2: '周二',
  3: '周三',
  4: '周四',
  5: '周五',
  6: '周六',
  7: '周日',
};

// ============================================================================
// 1. Term Start Date Validation
// ============================================================================

export interface TermStartValidationResult {
  valid: boolean;
  normalizedDate?: string;
  isMonday: boolean;
  alignedMonday?: string;
  warning?: string;
  error?: string;
}

/**
 * Validate a local YYYY-MM-DD semester start date, detect whether it falls on Monday,
 * and compute the Monday of its containing week for optional auto-alignment.
 */
export function validateTermStartDate(
  dateStr: string
): TermStartValidationResult {
  if (typeof dateStr !== 'string' || !dateStr.trim()) {
    return {
      valid: false,
      isMonday: false,
      error: '开学第一周日期不能为空，请提供 YYYY-MM-DD 格式日期',
    };
  }

  const trimmed = dateStr.trim();
  if (!/^\d{4}-\d{1,2}-\d{1,2}$/.test(trimmed)) {
    return {
      valid: false,
      isMonday: false,
      error: `开学日期格式无效（"${trimmed}"），需为 YYYY-MM-DD`,
    };
  }

  let parsed: Date;
  try {
    parsed = parseLocalDate(trimmed);
  } catch {
    return {
      valid: false,
      isMonday: false,
      error: `开学日期 "${trimmed}" 不是合法的公历日期`,
    };
  }

  const normalizedDate = formatLocalDate(parsed);
  const dow = getDayOfWeek(parsed);
  const isMonday = dow === 1;
  const alignedMonday = formatLocalDate(getWeekMonday(parsed));

  return {
    valid: true,
    normalizedDate,
    isMonday,
    alignedMonday,
    ...(!isMonday
      ? {
          warning: `${normalizedDate} 是${WEEKDAY_CN[dow]}（非周一），将自动对齐至所在周周一 ${alignedMonday}`,
        }
      : {}),
  };
}

// ============================================================================
// 2. Period Table Validation
// ============================================================================

export interface PeriodTableValidationResult {
  valid: boolean;
  errors: string[];
  normalizedPeriods?: PeriodItem[];
}

/**
 * Validate a timetable period table:
 * - Non-empty array (1..20 items)
 * - Period numbers are positive integers, strictly increasing with no duplicates
 * - Every period has valid HH:mm times with endTime > startTime
 * - Adjacent periods do not overlap or invert (curr.start >= prev.end)
 */
export function validatePeriodTable(
  periods: PeriodItem[]
): PeriodTableValidationResult {
  if (!Array.isArray(periods) || periods.length === 0) {
    return {
      valid: false,
      errors: ['节次时间表不能为空，至少需要 1 个节次'],
    };
  }

  if (periods.length > 20) {
    return {
      valid: false,
      errors: [`节次数量过多（${periods.length} 节），最多支持 20 节`],
    };
  }

  const errors: string[] = [];
  const normalizedPeriods: PeriodItem[] = [];
  const seenPeriods = new Set<number>();

  let prevPeriodNum: number | null = null;
  let prevEndMinutes: number | null = null;

  for (let i = 0; i < periods.length; i++) {
    const item = periods[i];
    if (!item || typeof item !== 'object') {
      errors.push(`第 ${i + 1} 项节次数据格式无效`);
      continue;
    }

    const periodNum = Number(item.period);
    if (!Number.isInteger(periodNum) || periodNum < 1) {
      errors.push(`第 ${i + 1} 项的节次号必须为正整数`);
    } else {
      if (seenPeriods.has(periodNum)) {
        errors.push(`节次号第 ${periodNum} 节出现重复`);
      }
      seenPeriods.add(periodNum);

      if (prevPeriodNum !== null && periodNum <= prevPeriodNum) {
        errors.push(
          `节次号未按正整数严格递增（第 ${periodNum} 节出现在第 ${prevPeriodNum} 节之后）`
        );
      }
      prevPeriodNum = periodNum;
    }

    let startMins: number | null = null;
    let endMins: number | null = null;

    if (typeof item.startTime !== 'string') {
      errors.push(`第 ${item.period ?? i + 1} 节缺少有效的开始时间`);
    } else {
      try {
        startMins = timeStrToMinutes(item.startTime);
      } catch {
        errors.push(
          `第 ${item.period ?? i + 1} 节开始时间格式无效（"${item.startTime}"）`
        );
      }
    }

    if (typeof item.endTime !== 'string') {
      errors.push(`第 ${item.period ?? i + 1} 节缺少有效的结束时间`);
    } else {
      try {
        endMins = timeStrToMinutes(item.endTime);
      } catch {
        errors.push(
          `第 ${item.period ?? i + 1} 节结束时间格式无效（"${item.endTime}"）`
        );
      }
    }

    if (startMins !== null && endMins !== null) {
      if (endMins <= startMins) {
        errors.push(
          `第 ${item.period ?? i + 1} 节结束时间（${item.endTime}）必须晚于开始时间（${item.startTime}）`
        );
      }
      if (prevEndMinutes !== null && startMins < prevEndMinutes) {
        errors.push(
          `第 ${item.period ?? i + 1} 节开始时间（${item.startTime}）早于上一节结束时间，存在时间重叠或倒挂`
        );
      }
      prevEndMinutes = endMins;
      if (Number.isInteger(periodNum) && periodNum >= 1) {
        normalizedPeriods.push({
          period: periodNum,
          startTime: minutesToTimeStr(startMins),
          endTime: minutesToTimeStr(endMins),
        });
      }
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return {
    valid: true,
    errors: [],
    normalizedPeriods,
  };
}

// ============================================================================
// 3. Constraints Patch Normalization & Validation
// ============================================================================

const CONSTRAINTS_KEY_ALIASES: Record<string, keyof ConstraintsPatch> = {
  dailyStartTime: 'dailyStartTime',
  availableStart: 'dailyStartTime',
  dailyEndTime: 'dailyEndTime',
  availableEnd: 'dailyEndTime',
  maxDailyMinutes: 'maxDailyMinutes',
  dailyMaxMinutes: 'maxDailyMinutes',
  minBlockMinutes: 'minBlockMinutes',
  maxBlockMinutes: 'maxBlockMinutes',
  breakMinutes: 'breakMinutes',
  restBetweenBlocksMinutes: 'breakMinutes',
  bufferRatio: 'bufferRatio',
  enableExamBoost: 'enableExamBoost',
  examWeightingEnabled: 'enableExamBoost',
};

/**
 * Normalize raw LLM or external constraints patch objects (accepting both canonical
 * `Constraints` keys and common semantic aliases) into a clean `ConstraintsPatch`.
 */
export function normalizeConstraintsPatch(
  raw: Record<string, unknown>
): ConstraintsPatch {
  const normalized: ConstraintsPatch = {};

  for (const [rawKey, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    const canonical = CONSTRAINTS_KEY_ALIASES[rawKey];
    if (!canonical) continue;

    switch (canonical) {
      case 'dailyStartTime':
      case 'dailyEndTime':
        if (typeof value === 'string') {
          normalized[canonical] = value.trim();
        } else {
          // Preserve invalid type so validator rejects it cleanly
          (normalized as Record<string, unknown>)[canonical] = value;
        }
        break;
      case 'maxDailyMinutes':
      case 'minBlockMinutes':
      case 'maxBlockMinutes':
      case 'breakMinutes':
        normalized[canonical] =
          typeof value === 'number' ? value : Number(value);
        break;
      case 'bufferRatio':
        normalized.bufferRatio =
          typeof value === 'number' ? value : Number(value);
        break;
      case 'enableExamBoost':
        (normalized as Record<string, unknown>).enableExamBoost = value;
        break;
    }
  }

  return normalized;
}

export interface ConstraintsPatchValidationResult {
  valid: boolean;
  errors: string[];
  normalizedPatch?: ConstraintsPatch;
}

/**
 * Deterministic hard-bound validation for scheduling constraints updates:
 * - dailyStartTime / dailyEndTime: valid HH:mm and end > start
 * - maxDailyMinutes: [60, 960]
 * - minBlockMinutes / maxBlockMinutes: [15, 360] and min <= max
 * - breakMinutes: [0, 120]
 * - bufferRatio: [0, 0.5]
 * - enableExamBoost: boolean
 */
export function validateConstraintsPatch(
  patch: ConstraintsPatch | Record<string, unknown>,
  currentConstraints?: Pick<
    Constraints,
    | 'dailyStartTime'
    | 'dailyEndTime'
    | 'minBlockMinutes'
    | 'maxBlockMinutes'
  >
): ConstraintsPatchValidationResult {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { valid: false, errors: ['约束修改项必须是对象'] };
  }

  const normalized = normalizeConstraintsPatch(
    patch as Record<string, unknown>
  );
  const keys = Object.keys(normalized) as Array<keyof ConstraintsPatch>;
  if (keys.length === 0) {
    return {
      valid: false,
      errors: ['约束修改项至少需包含一项受支持的约束字段'],
    };
  }

  const errors: string[] = [];
  const clean: ConstraintsPatch = {};

  let startMins: number | null = null;
  let endMins: number | null = null;

  if (normalized.dailyStartTime !== undefined) {
    if (typeof normalized.dailyStartTime !== 'string') {
      errors.push('每日可排程开始时间格式无效');
    } else {
      try {
        startMins = timeStrToMinutes(normalized.dailyStartTime);
        clean.dailyStartTime = minutesToTimeStr(startMins);
      } catch {
        errors.push(
          `每日开始时间格式无效（"${normalized.dailyStartTime}"），需为 HH:mm`
        );
      }
    }
  }

  if (normalized.dailyEndTime !== undefined) {
    if (typeof normalized.dailyEndTime !== 'string') {
      errors.push('每日可排程结束时间格式无效');
    } else {
      try {
        endMins = timeStrToMinutes(normalized.dailyEndTime);
        clean.dailyEndTime = minutesToTimeStr(endMins);
      } catch {
        errors.push(
          `每日结束时间格式无效（"${normalized.dailyEndTime}"），需为 HH:mm`
        );
      }
    }
  }

  // Cross-check dailyStartTime < dailyEndTime using patched or existing values
  const effStart =
    startMins ??
    (currentConstraints?.dailyStartTime
      ? (() => {
          try {
            return timeStrToMinutes(currentConstraints.dailyStartTime);
          } catch {
            return null;
          }
        })()
      : null);
  const effEnd =
    endMins ??
    (currentConstraints?.dailyEndTime
      ? (() => {
          try {
            return timeStrToMinutes(currentConstraints.dailyEndTime);
          } catch {
            return null;
          }
        })()
      : null);

  if (
    (normalized.dailyStartTime !== undefined ||
      normalized.dailyEndTime !== undefined) &&
    effStart !== null &&
    effEnd !== null &&
    effEnd <= effStart
  ) {
    errors.push('每日结束时间必须晚于每日开始时间');
  }

  if (normalized.maxDailyMinutes !== undefined) {
    const val = Math.round(normalized.maxDailyMinutes);
    if (!Number.isFinite(val) || val < 60 || val > 960) {
      errors.push('单日学习上限必须在 60~960 分钟之间');
    } else {
      clean.maxDailyMinutes = val;
    }
  }

  if (normalized.minBlockMinutes !== undefined) {
    const val = Math.round(normalized.minBlockMinutes);
    if (!Number.isFinite(val) || val < 15 || val > 360) {
      errors.push('最短单块时长必须在 15~360 分钟之间');
    } else {
      clean.minBlockMinutes = val;
    }
  }

  if (normalized.maxBlockMinutes !== undefined) {
    const val = Math.round(normalized.maxBlockMinutes);
    if (!Number.isFinite(val) || val < 15 || val > 360) {
      errors.push('最长单块时长必须在 15~360 分钟之间');
    } else {
      clean.maxBlockMinutes = val;
    }
  }

  const effMinBlock =
    clean.minBlockMinutes ?? currentConstraints?.minBlockMinutes ?? null;
  const effMaxBlock =
    clean.maxBlockMinutes ?? currentConstraints?.maxBlockMinutes ?? null;

  if (
    (normalized.minBlockMinutes !== undefined ||
      normalized.maxBlockMinutes !== undefined) &&
    effMinBlock !== null &&
    effMaxBlock !== null &&
    effMinBlock > effMaxBlock
  ) {
    errors.push(
      `最短单块时长（${effMinBlock} 分钟）不能大于最长单块时长（${effMaxBlock} 分钟）`
    );
  }

  if (normalized.breakMinutes !== undefined) {
    const val = Math.round(normalized.breakMinutes);
    if (!Number.isFinite(val) || val < 0 || val > 120) {
      errors.push('块间休息间隔必须在 0~120 分钟之间');
    } else {
      clean.breakMinutes = val;
    }
  }

  if (normalized.bufferRatio !== undefined) {
    const val = normalized.bufferRatio;
    if (!Number.isFinite(val) || val < 0 || val > 0.5) {
      errors.push('每日缓冲比例必须在 0~0.5 之间');
    } else {
      clean.bufferRatio = Math.round(val * 1000) / 1000;
    }
  }

  if (normalized.enableExamBoost !== undefined) {
    if (typeof normalized.enableExamBoost !== 'boolean') {
      errors.push('考前冲刺加权开关必须为布尔值');
    } else {
      clean.enableExamBoost = normalized.enableExamBoost;
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return {
    valid: true,
    errors: [],
    normalizedPatch: clean,
  };
}

// ============================================================================
// 4. Unified Action Grouping & Dependency Ordering
// ============================================================================

export type UnifiedActionGroupKey =
  | 'semester'
  | 'constraints'
  | 'schedule'
  | 'tasks'
  | 'study';

export interface GroupedActionItem {
  action: UnifiedAiAction;
  /** Original 0-based index in the source actions array */
  index: number;
}

export interface UnifiedActionGroup {
  key: UnifiedActionGroupKey;
  label: string;
  description: string;
  items: GroupedActionItem[];
}

const GROUP_META: Record<
  UnifiedActionGroupKey,
  { label: string; description: string }
> = {
  semester: {
    label: '学期与作息',
    description: '第一周开学日期与节次上下课时间表',
  },
  constraints: {
    label: '排程约束',
    description: '每日学习上限、时间窗口、单块时长与不可用时段',
  },
  schedule: {
    label: '课表与考试变动',
    description: '停课、调课、补课、考试与固定事件',
  },
  tasks: {
    label: '任务与拆解',
    description: '新建任务、自动拆分子块或调整截止与优先级',
  },
  study: {
    label: '学习内容细化',
    description: '为课程复习块补充章节大纲与重点备注',
  },
};

const GROUP_ORDER: readonly UnifiedActionGroupKey[] = [
  'semester',
  'constraints',
  'schedule',
  'tasks',
  'study',
];

export function getActionGroupKey(
  action: UnifiedAiAction
): UnifiedActionGroupKey {
  switch (action.type) {
    case 'update_term_start':
    case 'update_periods':
      return 'semester';
    case 'update_constraints':
    case 'add_unavailable':
    case 'add_course_restriction':
      return 'constraints';
    case 'cancel_course_slot':
    case 'add_fixed_event':
    case 'remove_fixed_event':
      return 'schedule';
    case 'create_task':
    case 'update_task':
      return 'tasks';
    case 'annotate_study_notes':
      return 'study';
  }
}

/**
 * Group a list of unified AI actions into the 5 canonical display groups,
 * omitting empty groups while preserving each item's original index.
 */
export function groupUnifiedActions(
  actions: UnifiedAiAction[]
): UnifiedActionGroup[] {
  const buckets = new Map<UnifiedActionGroupKey, GroupedActionItem[]>();
  for (const key of GROUP_ORDER) {
    buckets.set(key, []);
  }

  actions.forEach((action, index) => {
    const key = getActionGroupKey(action);
    buckets.get(key)!.push({ action, index });
  });

  const groups: UnifiedActionGroup[] = [];
  for (const key of GROUP_ORDER) {
    const items = buckets.get(key)!;
    if (items.length > 0) {
      groups.push({
        key,
        label: GROUP_META[key].label,
        description: GROUP_META[key].description,
        items,
      });
    }
  }
  return groups;
}

const EXECUTION_ORDER_RANK: Record<UnifiedAiAction['type'], number> = {
  // Stage 1: semester & period table
  update_term_start: 10,
  update_periods: 11,
  // Stage 2: constraints & unavailable windows
  update_constraints: 20,
  add_unavailable: 21,
  // Stage 3: course slots & fixed events & restrictions
  cancel_course_slot: 30,
  add_fixed_event: 31,
  remove_fixed_event: 32,
  add_course_restriction: 33,
  // Stage 4: tasks creation (with optional subtasks) & updates
  create_task: 40,
  update_task: 41,
  // Stage 5: study plan content annotations
  annotate_study_notes: 50,
};

/**
 * Return a new array of actions stably sorted in strict execution dependency order:
 * 1. update_term_start / update_periods
 * 2. update_constraints / add_unavailable
 * 3. cancel_course_slot / add_fixed_event / remove_fixed_event / add_course_restriction
 * 4. create_task / update_task
 * 5. annotate_study_notes
 */
export function sortActionsByExecutionOrder(
  actions: UnifiedAiAction[]
): UnifiedAiAction[] {
  return actions
    .map((action, originalIndex) => ({ action, originalIndex }))
    .sort((a, b) => {
      const rankDiff =
        EXECUTION_ORDER_RANK[a.action.type] -
        EXECUTION_ORDER_RANK[b.action.type];
      return rankDiff !== 0 ? rankDiff : a.originalIndex - b.originalIndex;
    })
    .map((entry) => entry.action);
}
