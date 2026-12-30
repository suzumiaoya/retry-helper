/**
 * OpenAI-compatible LLM service with Tauri native proxy, strict schema validation,
 * 1x retry, privacy allowlist, replay mode, and graceful degradation.
 * Implements FR-313, FR-314, FR-605, FR-606, NFR-1, NFR-2, NFR-3, NFR-7, NFR-8, Section 9.2, AC-09..AC-11.
 */

import { invoke } from '@tauri-apps/api/core';
import type {
  AdjustmentAction,
  AdjustmentPlan,
  AdjustmentPlanStatus,
  AiConversationTurn,
  Constraints,
  Course,
  CourseSlot,
  DayOfWeek,
  FixedEventType,
  LlmCallResult,
  LlmConfig,
  LlmFailureReason,
  LlmFeature,
  LlmStreamEvent,
  ParsedTaskDraft,
  PeriodItem,
  Settings,
  StudyNoteAnnotationItem,
  Task,
  TaskPriority,
  TaskSplitItem,
  TaskSplitSuggestion,
  TimePreference,
} from '../core/types';
import {
  normalizeConstraintsPatch,
  validateConstraintsPatch,
  validatePeriodTable,
  validateTermStartDate,
} from '../core/ai/compoundValidator';
import {
  formatLocalDate,
  formatLocalDateTime,
  getDayOfWeek,
  parseLocalDate,
  parseLocalDateTime,
  timeStrToMinutes,
} from '../core/dateUtils';
import { isTauriRuntime } from './storage';

export const PROMPT_VERSION = 'v1.0';

export const SYSTEM_PROMPTS: Record<LlmFeature, string> = {
  parse_task: `[PromptVersion: ${PROMPT_VERSION}]
你是“智能课程日程与学习规划系统”的任务解析助手。
你的职责：把用户的一句话任务描述解析为严格符合以下 JSON 结构的任务草稿（仅输出 JSON 对象，不要输出任何额外解释或时间排程）。
JSON Schema:
{
  "title": "string (必填，简洁任务标题)",
  "courseId": "string | null (若能从上下文 courses 中匹配到所属课程则填其 id，否则 null)",
  "courseNameHint": "string | null (文本中提到的课程名或简称)",
  "deadline": "string | null (本地时间 'YYYY-MM-DDTHH:mm:ss'，无截止则 null；结合 currentDateTime 换算相对日期)",
  "estimatedMinutes": "number (必填，正整数分钟，如 4 小时为 240)",
  "splittable": "boolean (超过 60 分钟通常为 true)",
  "priority": "'high' | 'medium' | 'low'",
  "timePreference": "'any' | 'day' | 'night'",
  "notes": "string (补充备注，无则空字符串)"
}`,

  split_task: `[PromptVersion: ${PROMPT_VERSION}]
你是“智能课程日程与学习规划系统”的任务拆解助手。
你的职责：把一个耗时较长的任务拆解为 2~4 个可独立推进的子块（单块建议 30~90 分钟，且所有 subtasks 的 estimatedMinutes 之和必须严格等于 totalMinutes）。
仅输出 JSON 对象，不得决定具体排程时间。
JSON Schema:
{
  "taskId": "string (可选，原任务 id)",
  "originalTitle": "string (必填，原任务标题)",
  "totalMinutes": "number (必填，与原任务总耗时一致)",
  "subtasks": [
    {
      "title": "string (必填，具体子步骤标题)",
      "estimatedMinutes": "number (必填，正整数分钟)",
      "notes": "string (可选)"
    }
  ],
  "rationale": "string (可选，简短拆解说明)"
}`,

  parse_adjustment: `[PromptVersion: ${PROMPT_VERSION}]
你是“智能课程日程与学习规划系统”的统一 AI Copilot 语义解析助手。
你的职责：将用户的自然语言、整段班群/教务通知或截图内容，一次性解析为严格符合 Schema 的结构化复合变更列表（actions），不要直接安排具体排程块时间（排程由确定性求解器完成）。
仅输出 JSON 对象。

允许在单次回复的 actions 数组中自由组合以下 11 类动作：
1. "add_unavailable": { type, label, dayOfWeek?: 1..7|null, date?: "YYYY-MM-DD"|null, startTime: "HH:mm", endTime: "HH:mm", summary }
2. "cancel_course_slot": { type, courseSlotId?, courseName?, dayOfWeek?: 1..7, date?: "YYYY-MM-DD", startTime?: "HH:mm", endTime?: "HH:mm", week?: number, scope: "this_week"|"all_weeks", summary }
3. "add_fixed_event": { type, title, eventType: "reschedule"|"makeup"|"exam"|"personal", startTime: "YYYY-MM-DDTHH:mm:ss", endTime: "YYYY-MM-DDTHH:mm:ss", allDay?: boolean, courseId?: string|null, summary }
4. "remove_fixed_event": { type, fixedEventId, summary }
5. "update_task": { type, taskId?, taskTitleHint?, patch: { deadline?: string|null, priority?: "high"|"medium"|"low", estimatedMinutes?: number, timePreference?: "any"|"day"|"night" }, summary }
6. "add_course_restriction": { type, courseId?, courseName?, date?: "YYYY-MM-DD"|null, dayOfWeek?: 1..7|null, startTime: "HH:mm", endTime: "HH:mm", summary }
7. "update_term_start": { type, termStartDate: "YYYY-MM-DD", alignToMonday?: boolean, summary }
8. "update_periods": { type, periods: [{ period: 1..20, startTime: "HH:mm", endTime: "HH:mm" }], summary }
9. "update_constraints": { type, patch: { dailyStartTime?: "HH:mm", dailyEndTime?: "HH:mm", maxDailyMinutes?: 60..960, minBlockMinutes?: 15..360, maxBlockMinutes?: 15..360, breakMinutes?: 0..120, bufferRatio?: 0..0.5, enableExamBoost?: boolean }, summary }
10. "create_task": { type, title, courseId?: string|null, courseNameHint?: string|null, deadline?: "YYYY-MM-DDTHH:mm:ss"|null, estimatedMinutes: number, splittable?: boolean, priority?: "high"|"medium"|"low", timePreference?: "any"|"day"|"night", notes?: string, subtasks?: [{ title, estimatedMinutes, notes? }], summary }（若提供 subtasks，各子块 estimatedMinutes 之和必须严格等于 estimatedMinutes）
11. "annotate_study_notes": { type, courseId?: string|null, courseName?: string|null, items: [{ titleHint?: string, blockIndex?: number, notes: string }], summary }

【关键追问澄清规则 — 严禁瞎猜】
- 当复合需求中存在关键信息缺失或歧义时（例如用户只说“第一节 8:20、最后一节 21:30、第一周在 9 月初”，但未明确具体哪一天开学、每节课多少分钟、课间与午休/晚课边界；或未明确关键考试日期），严禁凭空猜测或胡乱编造！
- 仅当上下文课表中确实存在对应星期/节次的已有课程时段时，才允许输出 "cancel_course_slot"；若用户提到临时实验/讲座调课但在当前课表中无对应原始时段，请仅用 "add_fixed_event"（eventType="reschedule" 或 "makeup"）记录调整后的新时段，切勿伪造不存在的停课动作。
- 必须返回 "status": "need_clarification"，"understood": true，在 "actions" 中保留已经明确的部分（若尚未有可确定动作则为空数组 []），并在 "questions" 中列出 1~3 个精准、简短的中文问题追问用户。
- 收到用户在多轮 conversationHistory 中的补充回答后，结合上下文一次性输出完整、可直接应用的 "status": "ready" 计划。
- 若输入完全无法理解（如乱码或与学习日程无关），返回 "status": "unrecognized", "understood": false, "actions": []。

顶层 JSON Schema:
{
  "status": "'ready' | 'need_clarification' | 'unrecognized'",
  "understood": "boolean",
  "rawInput": "string",
  "explanation": "string (简明中文说明已理解的复合变更、追问原因或无法解析的原因)",
  "actions": [ ... ],
  "questions": ["string (仅在 status 为 need_clarification 时必填，1~3 条精准中文追问)"],
  "validationErrors": ["string"] (可选)
}`,

  explain: `[PromptVersion: ${PROMPT_VERSION}]
你是“智能课程日程与学习规划系统”的排程说明助手。仅输出 JSON 对象：{"explanation": "string"}。`,
};

export interface OutboundFieldPreview {
  field: string;
  included: boolean;
  note: string;
}

export interface LlmContext {
  courses?: Course[];
  tasks?: Task[];
  courseSlots?: CourseSlot[];
  settings?: Settings;
  constraints?: Constraints;
  conversationHistory?: AiConversationTurn[];
  imageDataUrl?: string;
  now?: Date;
}

export type LlmMessageContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

export interface LlmChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string | LlmMessageContentPart[];
}

export interface LlmRequestPayload {
  model: string;
  temperature: number;
  response_format: { type: 'json_object' };
  messages: LlmChatMessage[];
}

export type ReplayResolver = (
  feature: LlmFeature,
  userInput: string,
  context?: LlmContext
) => LlmCallResult<unknown>;

export interface CallLlmParams {
  feature: LlmFeature;
  userInput: string;
  config: LlmConfig;
  context?: LlmContext;
  replayResolver?: ReplayResolver;
  signal?: AbortSignal;
  onStreamEvent?: (event: LlmStreamEvent) => void;
}

/**
 * FR-606 & AC-11: Return the exact transparency preview of fields sent (and never sent) to the LLM.
 * Kept strictly synchronized with `buildLlmRequestPayload`.
 */
export function getOutboundFieldsPreview(
  config: LlmConfig
): OutboundFieldPreview[] {
  return [
    {
      field: 'userInput',
      included: true,
      note: '用户本次输入的任务描述或日程调整文本',
    },
    {
      field: 'currentDateTime',
      included: true,
      note: '当前本地日期时间与学期周次（用于换算“明天”“下周五”等相对日期）',
    },
    {
      field: 'courses',
      included: true,
      note: '课程名称与内部 ID（用于归属课程匹配）',
    },
    {
      field: 'tasks',
      included: true,
      note: '任务标题、截止时间、预计耗时、优先级与状态（用于任务匹配与拆解）',
    },
    {
      field: 'courseSlots',
      included: true,
      note: '课程星期、节次与周次（用于停课/调课语义匹配）',
    },
    {
      field: 'periods',
      included: true,
      note: '当前节次作息时间表（用于校对上下课时间与节次）',
    },
    {
      field: 'constraints',
      included: true,
      note: '排程约束参数（每日上限、可排程时间窗口与单块时长）',
    },
    {
      field: 'conversationHistory',
      included: true,
      note: '当前会话的多轮追问上下文（仅在多轮澄清时随本轮一并发送）',
    },
    {
      field: 'imageAttachment',
      included: true,
      note: '仅在主动上传截图时发送压缩图片，用于识别教务/考试/群通知',
    },
    {
      field: 'teacherName',
      included: Boolean(config.sendTeacherName),
      note: config.sendTeacherName
        ? '授课教师姓名（已手动开启发送）'
        : '授课教师姓名（默认不发送，可在本页手动开启）',
    },
    {
      field: 'studentId',
      included: false,
      note: '学号（系统不采集、永不发送）',
    },
    {
      field: 'studentName',
      included: false,
      note: '学生姓名（系统不采集、永不发送）',
    },
    {
      field: 'identityNumber',
      included: false,
      note: '身份证号及教务凭证（系统不采集、永不发送）',
    },
    {
      field: 'apiKey',
      included: false,
      note: 'API Key 仅放入 HTTP Authorization 请求头，绝不写入请求消息正文',
    },
  ];
}

/**
 * Pure allowlist-based request payload builder (AC-11 verifiable in unit tests).
 * Strictly strips all identity fields and only includes teacher names when `config.sendTeacherName === true`.
 */
export function buildLlmRequestPayload(
  feature: LlmFeature,
  userInput: string,
  context: LlmContext | undefined,
  config: LlmConfig,
  retryHint?: string
): LlmRequestPayload {
  const now = context?.now ?? new Date();
  const userPayload: Record<string, unknown> = {
    promptVersion: PROMPT_VERSION,
    feature,
    userInput,
    currentDateTime: formatLocalDateTime(now),
    currentDate: formatLocalDate(now),
    currentDayOfWeek: getDayOfWeek(now),
  };

  if (context?.settings) {
    userPayload.semester = {
      termStartDate: context.settings.termStartDate,
      currentWeek: context.settings.currentWeek,
      minutesPerPeriod: context.settings.minutesPerPeriod,
      periods: context.settings.periods.map((p) => ({
        period: p.period,
        startTime: p.startTime,
        endTime: p.endTime,
      })),
    };
  }

  if (context?.constraints) {
    userPayload.constraints = {
      dailyStartTime: context.constraints.dailyStartTime,
      dailyEndTime: context.constraints.dailyEndTime,
      maxDailyMinutes: context.constraints.maxDailyMinutes,
      minBlockMinutes: context.constraints.minBlockMinutes,
      maxBlockMinutes: context.constraints.maxBlockMinutes,
      breakMinutes: context.constraints.breakMinutes,
      bufferRatio: context.constraints.bufferRatio,
      enableExamBoost: context.constraints.enableExamBoost,
      unavailableSlotsCount: context.constraints.unavailableSlots.length,
    };
  }

  if (context?.conversationHistory && context.conversationHistory.length > 0) {
    userPayload.conversationHistory = context.conversationHistory
      .slice(-10)
      .map((turn) => ({
        role: turn.role,
        text: turn.text,
        ...(turn.hasImage ? { hasImage: true } : {}),
      }));
  }

  if (context?.courses && context.courses.length > 0) {
    userPayload.courses = context.courses.map((course) => ({
      id: course.id,
      name: course.name,
    }));
  }

  if (context?.tasks && context.tasks.length > 0) {
    userPayload.tasks = context.tasks.map((task) => ({
      id: task.id,
      title: task.title,
      courseId: task.courseId ?? null,
      deadline: task.deadline ?? null,
      estimatedMinutes: task.estimatedMinutes,
      priority: task.priority,
      status: task.status,
    }));
  }

  if (context?.courseSlots && context.courseSlots.length > 0) {
    userPayload.courseSlots = context.courseSlots.map((slot) => {
      const sanitized: Record<string, unknown> = {
        id: slot.id,
        courseId: slot.courseId,
        dayOfWeek: slot.dayOfWeek,
        startPeriod: slot.startPeriod,
        endPeriod: slot.endPeriod,
        weeks: slot.weeks,
      };
      if (config.sendTeacherName) {
        sanitized.teacherName = slot.teacher;
      }
      return sanitized;
    });
  }

  const serializedPayload = JSON.stringify(userPayload);
  const imageDataUrl =
    typeof context?.imageDataUrl === 'string'
      ? context.imageDataUrl.trim()
      : '';

  const userMessage: LlmChatMessage = imageDataUrl
    ? {
        role: 'user',
        content: [
          { type: 'text', text: serializedPayload },
          { type: 'image_url', image_url: { url: imageDataUrl } },
        ],
      }
    : {
        role: 'user',
        content: serializedPayload,
      };

  const messages: LlmChatMessage[] = [
    { role: 'system', content: SYSTEM_PROMPTS[feature] },
    userMessage,
  ];

  if (retryHint) {
    messages.push({
      role: 'user',
      content: `上次返回未能通过格式校验：${retryHint}。请仅返回一个严格符合 Schema 的合法 JSON 对象。`,
    });
  }

  return {
    model: config.model.trim() || 'deepseek-chat',
    temperature: 0.1,
    response_format: { type: 'json_object' },
    messages,
  };
}

// ============================================================================
// Runtime JSON Extraction & Strict Schema Validation
// ============================================================================

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidDayOfWeek(value: unknown): value is DayOfWeek {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= 7
  );
}

function isValidTimeStr(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false;
  }
  try {
    timeStrToMinutes(value);
    return true;
  } catch {
    return false;
  }
}

function isValidDateStr(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false;
  }
  try {
    parseLocalDate(value);
    return /^\d{4}-\d{1,2}-\d{1,2}$/.test(value.trim());
  } catch {
    return false;
  }
}

function normalizeDateTimeStr(value: unknown): string | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  if (typeof value !== 'string') {
    throw new Error('datetime must be a string or null');
  }
  const parsed = parseLocalDateTime(value);
  return formatLocalDateTime(parsed);
}

const VALID_PRIORITIES = new Set<TaskPriority>(['high', 'medium', 'low']);
const VALID_TIME_PREFS = new Set<TimePreference>(['any', 'day', 'night']);
const VALID_FIXED_EVENT_TYPES = new Set<FixedEventType>([
  'reschedule',
  'makeup',
  'exam',
  'personal',
]);

/**
 * Extract and parse a JSON object from raw model text, supporting markdown fences.
 */
function parseJsonContent(rawText: string): { ok: true; value: unknown } | { ok: false; error: string } {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { ok: false, error: '模型返回内容为空' };
  }

  // 1. Direct JSON parse
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    // fall through
  }

  // 2. Markdown code fence extraction (```json ... ``` or ``` ... ```)
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenceMatch && fenceMatch[1]) {
    try {
      return { ok: true, value: JSON.parse(fenceMatch[1].trim()) };
    } catch {
      // fall through
    }
  }

  // 3. First balanced `{ ... }` substring fallback
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      return {
        ok: true,
        value: JSON.parse(trimmed.slice(firstBrace, lastBrace + 1)),
      };
    } catch {
      // fall through
    }
  }

  return { ok: false, error: '无法从模型响应中解析合法 JSON 对象' };
}

function validateParsedTaskDraft(
  raw: unknown
): { ok: true; data: ParsedTaskDraft } | { ok: false; error: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'parse_task 返回结果必须是对象' };
  }

  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  if (!title) {
    return { ok: false, error: '缺少有效的任务标题 (title)' };
  }

  const rawMinutes = Number(raw.estimatedMinutes);
  if (!Number.isFinite(rawMinutes) || rawMinutes <= 0 || rawMinutes > 2400) {
    return {
      ok: false,
      error: '预计耗时 (estimatedMinutes) 必须是 1~2400 之间的正数',
    };
  }
  const estimatedMinutes = Math.round(rawMinutes);

  let deadline: string | null = null;
  try {
    deadline = normalizeDateTimeStr(raw.deadline);
  } catch {
    return { ok: false, error: '截止时间 (deadline) 格式无效' };
  }

  const priority: TaskPriority =
    raw.priority === undefined
      ? 'medium'
      : VALID_PRIORITIES.has(raw.priority as TaskPriority)
        ? (raw.priority as TaskPriority)
        : ('' as TaskPriority);
  if (!priority) {
    return { ok: false, error: '优先级 (priority) 必须为 high/medium/low' };
  }

  const timePreference: TimePreference =
    raw.timePreference === undefined
      ? 'any'
      : VALID_TIME_PREFS.has(raw.timePreference as TimePreference)
        ? (raw.timePreference as TimePreference)
        : ('' as TimePreference);
  if (!timePreference) {
    return {
      ok: false,
      error: '时段偏好 (timePreference) 必须为 any/day/night',
    };
  }

  const splittable =
    typeof raw.splittable === 'boolean'
      ? raw.splittable
      : estimatedMinutes > 60;

  const courseId =
    typeof raw.courseId === 'string' && raw.courseId.trim()
      ? raw.courseId.trim()
      : null;
  const courseNameHint =
    typeof raw.courseNameHint === 'string' && raw.courseNameHint.trim()
      ? raw.courseNameHint.trim()
      : null;
  const notes = typeof raw.notes === 'string' ? raw.notes : '';

  return {
    ok: true,
    data: {
      title,
      courseId,
      courseNameHint,
      deadline,
      estimatedMinutes,
      splittable,
      priority,
      timePreference,
      notes,
    },
  };
}

function validateTaskSplitSuggestion(
  raw: unknown
): { ok: true; data: TaskSplitSuggestion } | { ok: false; error: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'split_task 返回结果必须是对象' };
  }

  const originalTitle =
    typeof raw.originalTitle === 'string' ? raw.originalTitle.trim() : '';
  if (!originalTitle) {
    return { ok: false, error: '缺少原任务标题 (originalTitle)' };
  }

  const totalMinutes = Math.round(Number(raw.totalMinutes));
  if (!Number.isFinite(totalMinutes) || totalMinutes <= 0) {
    return { ok: false, error: '总耗时 (totalMinutes) 必须为正整数' };
  }

  if (!Array.isArray(raw.subtasks) || raw.subtasks.length === 0) {
    return { ok: false, error: '拆解子任务列表 (subtasks) 不能为空' };
  }

  const subtasks: TaskSplitItem[] = [];
  let sumMinutes = 0;

  for (let i = 0; i < raw.subtasks.length; i++) {
    const item = raw.subtasks[i];
    if (!isPlainObject(item)) {
      return { ok: false, error: `subtasks[${i}] 必须是对象` };
    }
    const title = typeof item.title === 'string' ? item.title.trim() : '';
    const estimatedMinutes = Math.round(Number(item.estimatedMinutes));
    if (!title) {
      return { ok: false, error: `subtasks[${i}] 缺少有效标题` };
    }
    if (!Number.isFinite(estimatedMinutes) || estimatedMinutes <= 0) {
      return { ok: false, error: `subtasks[${i}] 的耗时必须为正数` };
    }
    sumMinutes += estimatedMinutes;
    subtasks.push({
      title,
      estimatedMinutes,
      ...(typeof item.notes === 'string' ? { notes: item.notes } : {}),
    });
  }

  if (sumMinutes !== totalMinutes) {
    return {
      ok: false,
      error: `拆解子块总耗时 (${sumMinutes} 分钟) 与原任务总耗时 (${totalMinutes} 分钟) 不一致`,
    };
  }

  return {
    ok: true,
    data: {
      ...(typeof raw.taskId === 'string' ? { taskId: raw.taskId } : {}),
      originalTitle,
      totalMinutes,
      subtasks,
      ...(typeof raw.rationale === 'string' ? { rationale: raw.rationale } : {}),
    },
  };
}

function validateAdjustmentAction(
  raw: unknown,
  index: number
): { ok: true; data: AdjustmentAction } | { ok: false; error: string } {
  if (!isPlainObject(raw) || typeof raw.type !== 'string') {
    return { ok: false, error: `actions[${index}] 缺少有效的 type 字段` };
  }

  const summary =
    typeof raw.summary === 'string' && raw.summary.trim()
      ? raw.summary.trim()
      : '';
  if (!summary) {
    return { ok: false, error: `actions[${index}] 缺少可读说明 (summary)` };
  }

  switch (raw.type) {
    case 'add_unavailable': {
      const label =
        typeof raw.label === 'string' && raw.label.trim()
          ? raw.label.trim()
          : '不可用时段';
      if (!isValidTimeStr(raw.startTime) || !isValidTimeStr(raw.endTime)) {
        return {
          ok: false,
          error: `actions[${index}] (add_unavailable) 起止时间格式无效`,
        };
      }
      if (timeStrToMinutes(raw.endTime) <= timeStrToMinutes(raw.startTime)) {
        return {
          ok: false,
          error: `actions[${index}] (add_unavailable) 结束时间必须晚于开始时间`,
        };
      }
      if (
        raw.dayOfWeek !== undefined &&
        raw.dayOfWeek !== null &&
        !isValidDayOfWeek(raw.dayOfWeek)
      ) {
        return {
          ok: false,
          error: `actions[${index}] (add_unavailable) dayOfWeek 必须在 1..7`,
        };
      }
      if (
        raw.date !== undefined &&
        raw.date !== null &&
        !isValidDateStr(raw.date)
      ) {
        return {
          ok: false,
          error: `actions[${index}] (add_unavailable) date 格式无效`,
        };
      }
      return {
        ok: true,
        data: {
          type: 'add_unavailable',
          label,
          dayOfWeek: (raw.dayOfWeek as DayOfWeek | null | undefined) ?? null,
          date: (raw.date as string | null | undefined) ?? null,
          startTime: raw.startTime,
          endTime: raw.endTime,
          summary,
        },
      };
    }

    case 'cancel_course_slot': {
      const scope =
        raw.scope === undefined
          ? 'this_week'
          : raw.scope === 'this_week' || raw.scope === 'all_weeks'
            ? raw.scope
            : null;
      if (!scope) {
        return {
          ok: false,
          error: `actions[${index}] (cancel_course_slot) scope 必须为 this_week 或 all_weeks`,
        };
      }
      if (raw.dayOfWeek !== undefined && !isValidDayOfWeek(raw.dayOfWeek)) {
        return {
          ok: false,
          error: `actions[${index}] (cancel_course_slot) dayOfWeek 必须在 1..7`,
        };
      }
      if (raw.date !== undefined && !isValidDateStr(raw.date)) {
        return {
          ok: false,
          error: `actions[${index}] (cancel_course_slot) date 格式无效`,
        };
      }
      if (raw.startTime !== undefined && !isValidTimeStr(raw.startTime)) {
        return {
          ok: false,
          error: `actions[${index}] (cancel_course_slot) startTime 格式无效`,
        };
      }
      if (raw.endTime !== undefined && !isValidTimeStr(raw.endTime)) {
        return {
          ok: false,
          error: `actions[${index}] (cancel_course_slot) endTime 格式无效`,
        };
      }
      return {
        ok: true,
        data: {
          type: 'cancel_course_slot',
          ...(typeof raw.courseSlotId === 'string'
            ? { courseSlotId: raw.courseSlotId }
            : {}),
          ...(typeof raw.courseName === 'string'
            ? { courseName: raw.courseName }
            : {}),
          ...(raw.dayOfWeek !== undefined ? { dayOfWeek: raw.dayOfWeek } : {}),
          ...(raw.date !== undefined ? { date: raw.date } : {}),
          ...(raw.startTime !== undefined ? { startTime: raw.startTime } : {}),
          ...(raw.endTime !== undefined ? { endTime: raw.endTime } : {}),
          ...(typeof raw.week === 'number' && Number.isInteger(raw.week)
            ? { week: raw.week }
            : {}),
          scope,
          summary,
        },
      };
    }

    case 'add_fixed_event': {
      const title = typeof raw.title === 'string' ? raw.title.trim() : '';
      if (!title) {
        return {
          ok: false,
          error: `actions[${index}] (add_fixed_event) 缺少标题`,
        };
      }
      if (!VALID_FIXED_EVENT_TYPES.has(raw.eventType as FixedEventType)) {
        return {
          ok: false,
          error: `actions[${index}] (add_fixed_event) eventType 无效`,
        };
      }
      let startTime: string | null = null;
      let endTime: string | null = null;
      try {
        startTime = normalizeDateTimeStr(raw.startTime);
        endTime = normalizeDateTimeStr(raw.endTime);
      } catch {
        return {
          ok: false,
          error: `actions[${index}] (add_fixed_event) 起止日期时间格式无效`,
        };
      }
      if (
        !startTime ||
        !endTime ||
        parseLocalDateTime(endTime).getTime() <=
          parseLocalDateTime(startTime).getTime()
      ) {
        return {
          ok: false,
          error: `actions[${index}] (add_fixed_event) 结束时间必须晚于开始时间`,
        };
      }
      return {
        ok: true,
        data: {
          type: 'add_fixed_event',
          title,
          eventType: raw.eventType as FixedEventType,
          startTime,
          endTime,
          ...(typeof raw.allDay === 'boolean' ? { allDay: raw.allDay } : {}),
          ...(raw.courseId === null || typeof raw.courseId === 'string'
            ? { courseId: raw.courseId }
            : {}),
          summary,
        },
      };
    }

    case 'remove_fixed_event': {
      const fixedEventId =
        typeof raw.fixedEventId === 'string' ? raw.fixedEventId.trim() : '';
      if (!fixedEventId) {
        return {
          ok: false,
          error: `actions[${index}] (remove_fixed_event) 缺少 fixedEventId`,
        };
      }
      return {
        ok: true,
        data: {
          type: 'remove_fixed_event',
          fixedEventId,
          summary,
        },
      };
    }

    case 'update_task': {
      if (!isPlainObject(raw.patch)) {
        return {
          ok: false,
          error: `actions[${index}] (update_task) 缺少 patch 对象`,
        };
      }
      const patch: {
        deadline?: string | null;
        priority?: TaskPriority;
        estimatedMinutes?: number;
        timePreference?: TimePreference;
      } = {};
      if ('deadline' in raw.patch) {
        try {
          patch.deadline = normalizeDateTimeStr(raw.patch.deadline);
        } catch {
          return {
            ok: false,
            error: `actions[${index}] (update_task) patch.deadline 格式无效`,
          };
        }
      }
      if ('priority' in raw.patch && raw.patch.priority !== undefined) {
        if (!VALID_PRIORITIES.has(raw.patch.priority as TaskPriority)) {
          return {
            ok: false,
            error: `actions[${index}] (update_task) patch.priority 无效`,
          };
        }
        patch.priority = raw.patch.priority as TaskPriority;
      }
      if (
        'estimatedMinutes' in raw.patch &&
        raw.patch.estimatedMinutes !== undefined
      ) {
        const mins = Math.round(Number(raw.patch.estimatedMinutes));
        if (!Number.isFinite(mins) || mins <= 0) {
          return {
            ok: false,
            error: `actions[${index}] (update_task) patch.estimatedMinutes 必须为正数`,
          };
        }
        patch.estimatedMinutes = mins;
      }
      if (
        'timePreference' in raw.patch &&
        raw.patch.timePreference !== undefined
      ) {
        if (!VALID_TIME_PREFS.has(raw.patch.timePreference as TimePreference)) {
          return {
            ok: false,
            error: `actions[${index}] (update_task) patch.timePreference 无效`,
          };
        }
        patch.timePreference = raw.patch.timePreference as TimePreference;
      }

      if (Object.keys(patch).length === 0) {
        return {
          ok: false,
          error: `actions[${index}] (update_task) patch 至少需包含一项有效修改`,
        };
      }

      return {
        ok: true,
        data: {
          type: 'update_task',
          ...(typeof raw.taskId === 'string' ? { taskId: raw.taskId } : {}),
          ...(typeof raw.taskTitleHint === 'string'
            ? { taskTitleHint: raw.taskTitleHint }
            : {}),
          patch,
          summary,
        },
      };
    }

    case 'add_course_restriction': {
      if (!isValidTimeStr(raw.startTime) || !isValidTimeStr(raw.endTime)) {
        return {
          ok: false,
          error: `actions[${index}] (add_course_restriction) 起止时间格式无效`,
        };
      }
      if (timeStrToMinutes(raw.endTime) <= timeStrToMinutes(raw.startTime)) {
        return {
          ok: false,
          error: `actions[${index}] (add_course_restriction) 结束时间必须晚于开始时间`,
        };
      }
      if (
        raw.dayOfWeek !== undefined &&
        raw.dayOfWeek !== null &&
        !isValidDayOfWeek(raw.dayOfWeek)
      ) {
        return {
          ok: false,
          error: `actions[${index}] (add_course_restriction) dayOfWeek 必须在 1..7`,
        };
      }
      if (
        raw.date !== undefined &&
        raw.date !== null &&
        !isValidDateStr(raw.date)
      ) {
        return {
          ok: false,
          error: `actions[${index}] (add_course_restriction) date 格式无效`,
        };
      }
      return {
        ok: true,
        data: {
          type: 'add_course_restriction',
          ...(typeof raw.courseId === 'string' ? { courseId: raw.courseId } : {}),
          ...(typeof raw.courseName === 'string'
            ? { courseName: raw.courseName }
            : {}),
          date: (raw.date as string | null | undefined) ?? null,
          dayOfWeek: (raw.dayOfWeek as DayOfWeek | null | undefined) ?? null,
          startTime: raw.startTime,
          endTime: raw.endTime,
          summary,
        },
      };
    }

    case 'update_term_start': {
      if (typeof raw.termStartDate !== 'string') {
        return {
          ok: false,
          error: `actions[${index}] (update_term_start) 缺少有效的 termStartDate`,
        };
      }
      const checked = validateTermStartDate(raw.termStartDate);
      if (!checked.valid || !checked.normalizedDate) {
        return {
          ok: false,
          error: `actions[${index}] (update_term_start) ${checked.error ?? '日期无效'}`,
        };
      }
      return {
        ok: true,
        data: {
          type: 'update_term_start',
          termStartDate: checked.normalizedDate,
          ...(typeof raw.alignToMonday === 'boolean'
            ? { alignToMonday: raw.alignToMonday }
            : {}),
          summary,
        },
      };
    }

    case 'update_periods': {
      if (!Array.isArray(raw.periods)) {
        return {
          ok: false,
          error: `actions[${index}] (update_periods) periods 必须是数组`,
        };
      }
      const checked = validatePeriodTable(raw.periods as PeriodItem[]);
      if (!checked.valid || !checked.normalizedPeriods) {
        return {
          ok: false,
          error: `actions[${index}] (update_periods) ${checked.errors[0] ?? '节次表无效'}`,
        };
      }
      return {
        ok: true,
        data: {
          type: 'update_periods',
          periods: checked.normalizedPeriods,
          summary,
        },
      };
    }

    case 'update_constraints': {
      if (!isPlainObject(raw.patch)) {
        return {
          ok: false,
          error: `actions[${index}] (update_constraints) 缺少 patch 对象`,
        };
      }
      const normalized = normalizeConstraintsPatch(raw.patch);
      const checked = validateConstraintsPatch(normalized);
      if (!checked.valid || !checked.normalizedPatch) {
        return {
          ok: false,
          error: `actions[${index}] (update_constraints) ${checked.errors[0] ?? '约束参数无效'}`,
        };
      }
      return {
        ok: true,
        data: {
          type: 'update_constraints',
          patch: checked.normalizedPatch,
          summary,
        },
      };
    }

    case 'create_task': {
      const title = typeof raw.title === 'string' ? raw.title.trim() : '';
      if (!title) {
        return {
          ok: false,
          error: `actions[${index}] (create_task) 缺少有效的任务标题 (title)`,
        };
      }
      const rawMinutes = Number(raw.estimatedMinutes);
      if (!Number.isFinite(rawMinutes) || rawMinutes <= 0 || rawMinutes > 2400) {
        return {
          ok: false,
          error: `actions[${index}] (create_task) estimatedMinutes 必须为 1~2400 之间的正数`,
        };
      }
      const estimatedMinutes = Math.round(rawMinutes);

      let deadline: string | null = null;
      try {
        deadline = normalizeDateTimeStr(raw.deadline);
      } catch {
        return {
          ok: false,
          error: `actions[${index}] (create_task) deadline 格式无效`,
        };
      }

      const priority: TaskPriority | undefined =
        raw.priority === undefined
          ? undefined
          : VALID_PRIORITIES.has(raw.priority as TaskPriority)
            ? (raw.priority as TaskPriority)
            : ('' as TaskPriority);
      if (raw.priority !== undefined && !priority) {
        return {
          ok: false,
          error: `actions[${index}] (create_task) priority 必须为 high/medium/low`,
        };
      }

      const timePreference: TimePreference | undefined =
        raw.timePreference === undefined
          ? undefined
          : VALID_TIME_PREFS.has(raw.timePreference as TimePreference)
            ? (raw.timePreference as TimePreference)
            : ('' as TimePreference);
      if (raw.timePreference !== undefined && !timePreference) {
        return {
          ok: false,
          error: `actions[${index}] (create_task) timePreference 必须为 any/day/night`,
        };
      }

      let subtasks: TaskSplitItem[] | undefined;
      if (raw.subtasks !== undefined && raw.subtasks !== null) {
        if (!Array.isArray(raw.subtasks)) {
          return {
            ok: false,
            error: `actions[${index}] (create_task) subtasks 必须是数组`,
          };
        }
        if (raw.subtasks.length > 0) {
          const parsedSubs: TaskSplitItem[] = [];
          let sum = 0;
          for (let j = 0; j < raw.subtasks.length; j++) {
            const sub = raw.subtasks[j];
            if (!isPlainObject(sub)) {
              return {
                ok: false,
                error: `actions[${index}] (create_task) subtasks[${j}] 必须是对象`,
              };
            }
            const subTitle =
              typeof sub.title === 'string' ? sub.title.trim() : '';
            const subMins = Math.round(Number(sub.estimatedMinutes));
            if (!subTitle || !Number.isFinite(subMins) || subMins <= 0) {
              return {
                ok: false,
                error: `actions[${index}] (create_task) subtasks[${j}] 缺少有效标题或耗时`,
              };
            }
            sum += subMins;
            parsedSubs.push({
              title: subTitle,
              estimatedMinutes: subMins,
              ...(typeof sub.notes === 'string' ? { notes: sub.notes } : {}),
            });
          }
          if (sum !== estimatedMinutes) {
            return {
              ok: false,
              error: `actions[${index}] (create_task) 子任务总耗时 (${sum} 分钟) 与主任务耗时 (${estimatedMinutes} 分钟) 不一致`,
            };
          }
          subtasks = parsedSubs;
        }
      }

      return {
        ok: true,
        data: {
          type: 'create_task',
          title,
          courseId:
            typeof raw.courseId === 'string' && raw.courseId.trim()
              ? raw.courseId.trim()
              : null,
          courseNameHint:
            typeof raw.courseNameHint === 'string' && raw.courseNameHint.trim()
              ? raw.courseNameHint.trim()
              : null,
          deadline,
          estimatedMinutes,
          ...(typeof raw.splittable === 'boolean'
            ? { splittable: raw.splittable }
            : {}),
          ...(priority ? { priority } : {}),
          ...(timePreference ? { timePreference } : {}),
          ...(typeof raw.notes === 'string' ? { notes: raw.notes } : {}),
          ...(subtasks ? { subtasks } : {}),
          summary,
        },
      };
    }

    case 'annotate_study_notes': {
      if (!Array.isArray(raw.items) || raw.items.length === 0) {
        return {
          ok: false,
          error: `actions[${index}] (annotate_study_notes) items 不能为空数组`,
        };
      }
      const items: StudyNoteAnnotationItem[] = [];
      for (let j = 0; j < raw.items.length; j++) {
        const entry = raw.items[j];
        if (!isPlainObject(entry)) {
          return {
            ok: false,
            error: `actions[${index}] (annotate_study_notes) items[${j}] 必须是对象`,
          };
        }
        const notes = typeof entry.notes === 'string' ? entry.notes.trim() : '';
        if (!notes) {
          return {
            ok: false,
            error: `actions[${index}] (annotate_study_notes) items[${j}] 缺少有效的备注内容 (notes)`,
          };
        }
        if (
          entry.blockIndex !== undefined &&
          entry.blockIndex !== null &&
          (!Number.isInteger(Number(entry.blockIndex)) ||
            Number(entry.blockIndex) < 1)
        ) {
          return {
            ok: false,
            error: `actions[${index}] (annotate_study_notes) items[${j}].blockIndex 必须为正整数`,
          };
        }
        items.push({
          ...(typeof entry.titleHint === 'string' && entry.titleHint.trim()
            ? { titleHint: entry.titleHint.trim() }
            : {}),
          ...(entry.blockIndex !== undefined && entry.blockIndex !== null
            ? { blockIndex: Math.trunc(Number(entry.blockIndex)) }
            : {}),
          notes,
        });
      }
      return {
        ok: true,
        data: {
          type: 'annotate_study_notes',
          courseId:
            typeof raw.courseId === 'string' && raw.courseId.trim()
              ? raw.courseId.trim()
              : null,
          courseName:
            typeof raw.courseName === 'string' && raw.courseName.trim()
              ? raw.courseName.trim()
              : null,
          items,
          summary,
        },
      };
    }

    default:
      return {
        ok: false,
        error: `actions[${index}] 包含不受支持的变更类型 "${raw.type}"`,
      };
  }
}

const VALID_PLAN_STATUSES = new Set<AdjustmentPlanStatus>([
  'ready',
  'need_clarification',
  'unrecognized',
]);

function validateAdjustmentPlan(
  raw: unknown,
  fallbackRawInput: string
): { ok: true; data: AdjustmentPlan } | { ok: false; error: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'parse_adjustment 返回结果必须是对象' };
  }

  let status: AdjustmentPlanStatus | undefined;
  if (raw.status !== undefined) {
    if (
      typeof raw.status !== 'string' ||
      !VALID_PLAN_STATUSES.has(raw.status as AdjustmentPlanStatus)
    ) {
      return {
        ok: false,
        error: 'status 必须为 ready / need_clarification / unrecognized',
      };
    }
    status = raw.status as AdjustmentPlanStatus;
  }

  let understood: boolean;
  if (typeof raw.understood === 'boolean') {
    understood = raw.understood;
  } else if (status !== undefined) {
    understood = status !== 'unrecognized';
  } else {
    return { ok: false, error: '缺少 understood 布尔字段' };
  }

  const effectiveStatus: AdjustmentPlanStatus =
    status ?? (understood ? 'ready' : 'unrecognized');

  const explanation =
    typeof raw.explanation === 'string' ? raw.explanation.trim() : '';
  if (!explanation) {
    return { ok: false, error: '缺少解释说明 (explanation)' };
  }

  if (!Array.isArray(raw.actions)) {
    return { ok: false, error: 'actions 字段必须是数组' };
  }

  const actions: AdjustmentAction[] = [];
  for (let i = 0; i < raw.actions.length; i++) {
    const validated = validateAdjustmentAction(raw.actions[i], i);
    if (!validated.ok) {
      return validated;
    }
    actions.push(validated.data);
  }

  const questions = Array.isArray(raw.questions)
    ? raw.questions
        .filter((item): item is string => typeof item === 'string')
        .map((q) => q.trim())
        .filter(Boolean)
        .slice(0, 4)
    : undefined;

  if (effectiveStatus === 'need_clarification') {
    if (!questions || questions.length === 0) {
      return {
        ok: false,
        error: 'status 为 need_clarification 时必须提供 1~4 条追问 (questions)',
      };
    }
    understood = true;
  } else if (effectiveStatus === 'ready') {
    if (actions.length === 0) {
      return {
        ok: false,
        error: 'understood 为 true（status=ready）时 actions 不能为空',
      };
    }
    understood = true;
  } else {
    understood = false;
  }

  const validationErrors = Array.isArray(raw.validationErrors)
    ? raw.validationErrors.filter((item): item is string => typeof item === 'string')
    : undefined;

  return {
    ok: true,
    data: {
      understood,
      status: effectiveStatus,
      rawInput:
        typeof raw.rawInput === 'string' && raw.rawInput.trim()
          ? raw.rawInput
          : fallbackRawInput,
      explanation,
      actions,
      ...(questions && questions.length > 0 ? { questions } : {}),
      ...(validationErrors && validationErrors.length > 0
        ? { validationErrors }
        : {}),
    },
  };
}

function validateFeatureResponse(
  feature: LlmFeature,
  raw: unknown,
  userInput: string
): { ok: true; data: unknown } | { ok: false; error: string } {
  switch (feature) {
    case 'parse_task':
      return validateParsedTaskDraft(raw);
    case 'split_task':
      return validateTaskSplitSuggestion(raw);
    case 'parse_adjustment':
      return validateAdjustmentPlan(raw, userInput);
    case 'explain': {
      if (
        isPlainObject(raw) &&
        typeof raw.explanation === 'string' &&
        raw.explanation.trim()
      ) {
        return { ok: true, data: { explanation: raw.explanation.trim() } };
      }
      return { ok: false, error: 'explain 返回结果缺少 explanation 字符串' };
    }
  }
}

// ============================================================================
// HTTP / Tauri Proxy Transport
// ============================================================================

function buildChatCompletionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (trimmed.endsWith('/chat/completions')) {
    return trimmed;
  }
  return `${trimmed}/chat/completions`;
}

export function isLocalhostUrl(url: string): boolean {
  return /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?(?:\/|$)/i.test(
    url.trim()
  );
}

/**
 * Normalizes an OpenAI-compatible base URL into its `/models` discovery endpoint.
 * - Trims whitespace and trailing slashes
 * - Preserves URLs already ending with `/models`
 * - Strips trailing `/chat/completions` before appending `/models`
 */
export function normalizeModelsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (!trimmed) {
    return '';
  }
  if (/\/models$/i.test(trimmed)) {
    return trimmed;
  }
  const withoutChatCompletions = trimmed
    .replace(/\/chat\/completions$/i, '')
    .replace(/\/+$/, '');
  if (!withoutChatCompletions) {
    return '';
  }
  return `${withoutChatCompletions}/models`;
}

function extractModelId(item: unknown): string | null {
  if (typeof item === 'string') {
    const trimmed = item.trim();
    return trimmed || null;
  }
  if (isPlainObject(item)) {
    const candidate =
      typeof item.id === 'string'
        ? item.id
        : typeof item.name === 'string'
          ? item.name
          : typeof item.model === 'string'
            ? item.model
            : '';
    const trimmed = candidate.trim();
    return trimmed || null;
  }
  return null;
}

/**
 * Parses an OpenAI / proxy / Ollama `/models` response body into a deduplicated,
 * stably sorted ascending list of non-empty model IDs.
 * Supports:
 * - `{ data: [{ id }] }` (OpenAI standard)
 * - `{ models: [{ id | name | model }] }` (Ollama & compatible proxies)
 * - Top-level arrays of strings or model objects
 */
export function parseModelsResponse(rawText: string): string[] {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }

  let rawList: unknown[] = [];
  if (Array.isArray(parsed)) {
    rawList = parsed;
  } else if (isPlainObject(parsed)) {
    if (Array.isArray(parsed.data)) {
      rawList = parsed.data;
    } else if (Array.isArray(parsed.models)) {
      rawList = parsed.models;
    }
  }

  const seen = new Set<string>();
  const models: string[] = [];
  for (const item of rawList) {
    const id = extractModelId(item);
    if (id && !seen.has(id)) {
      seen.add(id);
      models.push(id);
    }
  }

  models.sort(
    (a, b) => a.localeCompare(b, 'en') || (a < b ? -1 : a > b ? 1 : 0)
  );
  return models;
}

export type FetchLlmModelsFailureReason =
  | 'invalid_url'
  | 'missing_api_key'
  | 'timeout'
  | 'http_error'
  | 'cors'
  | 'network'
  | 'invalid_json'
  | 'empty'
  | 'aborted';

export type FetchLlmModelsResult =
  | {
      ok: true;
      models: string[];
      url: string;
      latencyMs: number;
      viaNativeProxy: boolean;
    }
  | {
      ok: false;
      models: string[];
      url: string;
      reason: FetchLlmModelsFailureReason;
      message: string;
      latencyMs?: number;
      viaNativeProxy: boolean;
    };

/**
 * Fetches available models from the configured OpenAI-compatible `/models` endpoint.
 * Uses Tauri native Rust HTTP command (`llm_fetch_models`) on desktop/Android to avoid CORS,
 * and falls back to browser `fetch` with AbortController timeout on Web.
 */
export async function fetchLlmModels(
  config: Pick<LlmConfig, 'baseUrl' | 'apiKey' | 'timeoutMs'>,
  externalSignal?: AbortSignal
): Promise<FetchLlmModelsResult> {
  const viaNativeProxy = isTauriRuntime();
  const baseUrl = config.baseUrl.trim();

  if (!/^https?:\/\//i.test(baseUrl)) {
    return {
      ok: false,
      models: [],
      url: '',
      reason: 'invalid_url',
      message: '接口地址无效：请输入以 http:// 或 https:// 开头的地址',
      viaNativeProxy,
    };
  }

  const url = normalizeModelsUrl(baseUrl);
  if (!url) {
    return {
      ok: false,
      models: [],
      url: '',
      reason: 'invalid_url',
      message: '无法解析模型列表接口地址，请检查 Base URL',
      viaNativeProxy,
    };
  }

  const apiKey = config.apiKey.trim();
  if (!apiKey && !isLocalhostUrl(baseUrl)) {
    return {
      ok: false,
      models: [],
      url,
      reason: 'missing_api_key',
      message: '请先填写 API Key 后再获取模型列表，或直接手动输入模型名',
      viaNativeProxy,
    };
  }

  const timeoutMs = Math.max(
    1_000,
    Math.min(30_000, Math.round(config.timeoutMs || 15_000))
  );

  const startedAt = Date.now();
  let rawText = '';

  if (viaNativeProxy) {
    if (externalSignal?.aborted) {
      return {
        ok: false,
        models: [],
        url,
        reason: 'aborted',
        message: '获取模型列表已取消',
        viaNativeProxy: true,
      };
    }

    try {
      rawText = await invoke<string>('llm_fetch_models', {
        url,
        apiKey,
        timeoutMs,
      });
    } catch (err) {
      const latencyMs = Date.now() - startedAt;
      const msg = err instanceof Error ? err.message : String(err);
      const lower = msg.toLowerCase();
      if (lower.includes('timeout') || msg.includes('超时')) {
        return {
          ok: false,
          models: [],
          url,
          reason: 'timeout',
          message: msg,
          latencyMs,
          viaNativeProxy: true,
        };
      }
      if (msg.includes('HTTP ')) {
        return {
          ok: false,
          models: [],
          url,
          reason: 'http_error',
          message: msg,
          latencyMs,
          viaNativeProxy: true,
        };
      }
      return {
        ok: false,
        models: [],
        url,
        reason: 'network',
        message: msg,
        latencyMs,
        viaNativeProxy: true,
      };
    }
  } else {
    const controller = new AbortController();
    let timedOut = false;

    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        return {
          ok: false,
          models: [],
          url,
          reason: 'aborted',
          message: '获取模型列表已取消',
          viaNativeProxy: false,
        };
      }
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    try {
      const headers: Record<string, string> = {
        Accept: 'application/json',
      };
      if (apiKey) {
        headers.Authorization = `Bearer ${apiKey}`;
      }

      const response = await fetch(url, {
        method: 'GET',
        headers,
        signal: controller.signal,
      });

      const responseText = await response.text();
      if (!response.ok) {
        const snippet = responseText.slice(0, 300).trim();
        return {
          ok: false,
          models: [],
          url,
          reason: 'http_error',
          message: snippet
            ? `获取模型列表失败：HTTP ${response.status} ${response.statusText}：${snippet}`
            : `获取模型列表失败：HTTP ${response.status} ${response.statusText}`,
          latencyMs: Date.now() - startedAt,
          viaNativeProxy: false,
        };
      }

      rawText = responseText;
    } catch (err) {
      const latencyMs = Date.now() - startedAt;
      if (timedOut) {
        return {
          ok: false,
          models: [],
          url,
          reason: 'timeout',
          message: `获取模型列表超时（超过 ${Math.round(timeoutMs / 1000)} 秒），可继续手动输入模型名`,
          latencyMs,
          viaNativeProxy: false,
        };
      }
      if (externalSignal?.aborted) {
        return {
          ok: false,
          models: [],
          url,
          reason: 'aborted',
          message: '获取模型列表已取消',
          latencyMs,
          viaNativeProxy: false,
        };
      }
      const detail = err instanceof Error ? err.message : String(err);
      const isCorsLike =
        err instanceof TypeError ||
        /failed to fetch|load failed|networkerror|cors/i.test(detail);
      if (isCorsLike) {
        return {
          ok: false,
          models: [],
          url,
          reason: 'cors',
          message:
            '当前接口在浏览器端可能被跨域（CORS）策略拦截或无法直连，无法自动获取模型列表；您仍可继续手动输入模型名，或在桌面/Android 客户端免 CORS 自动获取。',
          latencyMs,
          viaNativeProxy: false,
        };
      }
      return {
        ok: false,
        models: [],
        url,
        reason: 'network',
        message: `获取模型列表失败：${detail}`,
        latencyMs,
        viaNativeProxy: false,
      };
    } finally {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  }

  const latencyMs = Date.now() - startedAt;

  try {
    JSON.parse(rawText.trim());
  } catch {
    return {
      ok: false,
      models: [],
      url,
      reason: 'invalid_json',
      message: '接口返回的内容不是合法 JSON，无法解析模型列表；请继续手动输入模型名',
      latencyMs,
      viaNativeProxy,
    };
  }

  const models = parseModelsResponse(rawText);
  if (models.length === 0) {
    return {
      ok: false,
      models: [],
      url,
      reason: 'empty',
      message: '接口未返回可用模型列表（可能不支持 /models 端点），请继续手动输入模型名',
      latencyMs,
      viaNativeProxy,
    };
  }

  return {
    ok: true,
    models,
    url,
    latencyMs,
    viaNativeProxy,
  };
}

interface RawTransportSuccess {
  ok: true;
  bodyText: string;
  streamed?: boolean;
  content?: string;
  reasoningText?: string;
}

interface RawTransportFailure {
  ok: false;
  reason: LlmFailureReason;
  message: string;
}

interface SseParseState {
  content: string;
  reasoning: string;
  hasEmittedReasoningStage: boolean;
  sawAnyData: boolean;
}

function processSseLine(
  rawLine: string,
  state: SseParseState,
  onStreamEvent?: (event: LlmStreamEvent) => void
): void {
  const trimmed = rawLine.trim();
  if (!trimmed || !trimmed.startsWith('data:')) {
    return;
  }

  const dataStr = trimmed.slice(5).trim();
  if (!dataStr || dataStr === '[DONE]') {
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(dataStr);
  } catch {
    return;
  }

  if (!isPlainObject(parsed)) {
    return;
  }

  const choices = parsed.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    return;
  }

  const firstChoice = choices[0];
  if (!isPlainObject(firstChoice)) {
    return;
  }

  state.sawAnyData = true;

  const delta = isPlainObject(firstChoice.delta) ? firstChoice.delta : null;
  const message = isPlainObject(firstChoice.message) ? firstChoice.message : null;
  const source = delta ?? message;
  if (!source) {
    return;
  }

  const reasoningPiece =
    typeof source.reasoning_content === 'string'
      ? source.reasoning_content
      : typeof source.reasoning === 'string'
        ? source.reasoning
        : '';

  if (reasoningPiece) {
    if (!state.hasEmittedReasoningStage) {
      state.hasEmittedReasoningStage = true;
      onStreamEvent?.({
        type: 'stage',
        stage: 'reasoning',
        label: '模型正在深度思考…',
      });
    }
    state.reasoning += reasoningPiece;
    onStreamEvent?.({
      type: 'reasoning_delta',
      text: reasoningPiece,
    });
  }

  const contentPiece = typeof source.content === 'string' ? source.content : '';
  if (contentPiece) {
    state.content += contentPiece;
    onStreamEvent?.({
      type: 'content_delta',
      length: state.content.length,
    });
  }
}

async function readSseResponseStream(
  response: Response,
  onStreamEvent?: (event: LlmStreamEvent) => void
): Promise<{ content: string; reasoningText?: string; sawAnyData: boolean }> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder('utf-8');
  const state: SseParseState = {
    content: '',
    reasoning: '',
    hasEmittedReasoningStage: false,
    sawAnyData: false,
  };
  let lineBuffer = '';

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      lineBuffer += decoder.decode(value, { stream: true });
      const lines = lineBuffer.split(/\r?\n/);
      lineBuffer = lines.pop() ?? '';
      for (const line of lines) {
        processSseLine(line, state, onStreamEvent);
      }
    }
    lineBuffer += decoder.decode();
    if (lineBuffer.trim()) {
      for (const line of lineBuffer.split(/\r?\n/)) {
        processSseLine(line, state, onStreamEvent);
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore if already released
    }
  }

  const trimmedReasoning = state.reasoning.trim();
  return {
    content: state.content,
    ...(trimmedReasoning ? { reasoningText: state.reasoning } : {}),
    sawAnyData: state.sawAnyData,
  };
}

function parseBufferedSseText(
  rawText: string,
  onStreamEvent?: (event: LlmStreamEvent) => void
): { content: string; reasoningText?: string; sawAnyData: boolean } {
  const state: SseParseState = {
    content: '',
    reasoning: '',
    hasEmittedReasoningStage: false,
    sawAnyData: false,
  };
  for (const line of rawText.split(/\r?\n/)) {
    processSseLine(line, state, onStreamEvent);
  }
  const trimmedReasoning = state.reasoning.trim();
  return {
    content: state.content,
    ...(trimmedReasoning ? { reasoningText: state.reasoning } : {}),
    sawAnyData: state.sawAnyData,
  };
}

async function sendCompletionRequest(
  url: string,
  apiKey: string,
  bodyJson: string,
  timeoutMs: number,
  externalSignal?: AbortSignal,
  streamOptions?: {
    expectStream: boolean;
    onStreamEvent?: (event: LlmStreamEvent) => void;
  }
): Promise<RawTransportSuccess | RawTransportFailure> {
  if (isTauriRuntime()) {
    if (externalSignal?.aborted) {
      return { ok: false, reason: 'aborted', message: '请求已取消' };
    }
    try {
      const bodyText = await invoke<string>('llm_proxy_request', {
        url,
        apiKey,
        bodyJson,
        timeoutMs,
      });
      if (externalSignal?.aborted) {
        return { ok: false, reason: 'aborted', message: '请求已取消' };
      }
      return { ok: true, bodyText };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const lower = msg.toLowerCase();
      if (lower.includes('timeout') || msg.includes('超时')) {
        return { ok: false, reason: 'timeout', message: msg };
      }
      if (msg.startsWith('HTTP ')) {
        return { ok: false, reason: 'http_error', message: msg };
      }
      return { ok: false, reason: 'network', message: msg };
    }
  }

  // Web fetch with AbortController timeout
  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      return { ok: false, reason: 'aborted', message: '请求已取消' };
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (streamOptions?.expectStream) {
      headers.Accept = 'text/event-stream, application/json';
    }
    const trimmedKey = apiKey.trim();
    if (trimmedKey) {
      headers.Authorization = `Bearer ${trimmedKey}`;
    }

    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: bodyJson,
      signal: controller.signal,
    });

    if (!response.ok) {
      const responseText = await response.text();
      const snippet = responseText.slice(0, 300);
      return {
        ok: false,
        reason: 'http_error',
        message: `HTTP ${response.status} ${response.statusText}: ${snippet}`,
      };
    }

    const contentType = (
      response.headers?.get?.('content-type') ?? ''
    ).toLowerCase();
    const isSseResponse = contentType.includes('text/event-stream');

    if (
      streamOptions?.expectStream &&
      isSseResponse &&
      response.body &&
      typeof response.body.getReader === 'function'
    ) {
      const streamed = await readSseResponseStream(
        response,
        streamOptions.onStreamEvent
      );
      return {
        ok: true,
        bodyText: '',
        streamed: true,
        content: streamed.content,
        reasoningText: streamed.reasoningText,
      };
    }

    const responseText = await response.text();

    // Resilient fallback: handle relays that return SSE payloads without text/event-stream header
    if (
      streamOptions?.expectStream &&
      (isSseResponse || responseText.trimStart().startsWith('data:'))
    ) {
      const parsedSse = parseBufferedSseText(
        responseText,
        streamOptions.onStreamEvent
      );
      if (parsedSse.sawAnyData) {
        return {
          ok: true,
          bodyText: responseText,
          streamed: true,
          content: parsedSse.content,
          reasoningText: parsedSse.reasoningText,
        };
      }
    }

    return { ok: true, bodyText: responseText };
  } catch (err) {
    if (timedOut) {
      return {
        ok: false,
        reason: 'timeout',
        message: `大模型请求超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`,
      };
    }
    if (externalSignal?.aborted) {
      return { ok: false, reason: 'aborted', message: '请求已取消' };
    }
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      reason: 'network',
      message: `网络请求失败（可能离线或被跨域策略拦截）：${detail}`,
    };
  } finally {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

function extractAssistantMessageContent(
  envelopeText: string
):
  | { ok: true; content: string; reasoningText?: string }
  | { ok: false; error: string } {
  let envelope: unknown;
  try {
    envelope = JSON.parse(envelopeText);
  } catch {
    return { ok: false, error: '服务端返回的响应不是合法 JSON' };
  }

  if (!isPlainObject(envelope)) {
    return { ok: false, error: '服务端响应结构异常' };
  }

  const choices = envelope.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    return { ok: false, error: '服务端响应缺少 choices 字段' };
  }

  const firstChoice = choices[0];
  if (!isPlainObject(firstChoice) || !isPlainObject(firstChoice.message)) {
    return { ok: false, error: '服务端响应缺少 choices[0].message' };
  }

  const content = firstChoice.message.content;
  if (typeof content !== 'string') {
    return { ok: false, error: '模型返回内容不是文本字符串' };
  }

  const rawReasoning =
    typeof firstChoice.message.reasoning_content === 'string'
      ? firstChoice.message.reasoning_content
      : typeof firstChoice.message.reasoning === 'string'
        ? firstChoice.message.reasoning
        : undefined;
  const reasoningText =
    rawReasoning && rawReasoning.trim() ? rawReasoning : undefined;

  return {
    ok: true,
    content,
    ...(reasoningText ? { reasoningText } : {}),
  };
}

/**
 * Call LLM for a structured feature with replay mode, strict schema validation,
 * at most 1 retry on timeout/schema/JSON errors, and structured FR-314 fallback errors.
 */
export async function callLlm<T>(
  params: CallLlmParams
): Promise<LlmCallResult<T>> {
  const {
    feature,
    userInput,
    config,
    context,
    replayResolver,
    signal,
    onStreamEvent,
  } = params;

  const coursesCount = context?.courses?.length ?? 0;
  const tasksCount = context?.tasks?.length ?? 0;
  onStreamEvent?.({
    type: 'stage',
    stage: 'context',
    label: `已读取 ${coursesCount} 门课程 · ${tasksCount} 项任务上下文`,
  });

  // AC-10 & NFR-2: Replay mode NEVER makes any network call.
  if (config.replayMode) {
    onStreamEvent?.({
      type: 'stage',
      stage: 'requesting',
      label: '正在离线回放库中匹配场景…',
    });

    if (!replayResolver) {
      return {
        ok: false,
        reason: 'replay_miss',
        message: '演示回放模式未提供响应解析器，请使用手动表单继续操作',
        step: 'replay_lookup',
        fromReplay: true,
      };
    }

    const replayResult = replayResolver(feature, userInput, context);
    if (!replayResult.ok) {
      return {
        ...replayResult,
        fromReplay: true,
      };
    }

    onStreamEvent?.({
      type: 'stage',
      stage: 'validating',
      label: '正在执行本地结构化与规则校验…',
    });

    const validated = validateFeatureResponse(
      feature,
      replayResult.data,
      userInput
    );
    if (!validated.ok) {
      return {
        ok: false,
        reason: 'schema',
        message: `回放数据校验失败：${validated.error}`,
        step: 'replay_validation',
        fromReplay: true,
      };
    }

    return {
      ok: true,
      data: validated.data as T,
      fromReplay: true,
      latencyMs: replayResult.latencyMs ?? 0,
      ...(replayResult.reasoningText
        ? { reasoningText: replayResult.reasoningText }
        : {}),
    };
  }

  // Live mode pre-flight config checks
  const baseUrl = config.baseUrl.trim();
  if (!/^https?:\/\//i.test(baseUrl)) {
    return {
      ok: false,
      reason: 'network',
      message: '大模型接口地址无效（需以 http:// 或 https:// 开头），请检查设置或改用手动操作',
      step: 'config_check',
    };
  }

  if (!config.apiKey.trim() && !isLocalhostUrl(baseUrl)) {
    return {
      ok: false,
      reason: 'missing_api_key',
      message: '尚未配置大模型 API Key，请先在设置中填写或开启“演示回放模式”',
      step: 'config_check',
    };
  }

  const url = buildChatCompletionsUrl(baseUrl);
  const timeoutMs = Math.max(
    1_000,
    Math.min(120_000, Math.round(config.timeoutMs || 60_000))
  );
  const enableWebStreaming = Boolean(onStreamEvent) && !isTauriRuntime();
  const modelLabel = config.model.trim() || 'deepseek-chat';

  // NFR-1 & NFR-8: At most 2 attempts (1 initial + 1 retry)
  const MAX_ATTEMPTS = 2;
  let lastError: LlmCallResult<T> = {
    ok: false,
    reason: 'network',
    message: '大模型调用失败',
    step: 'network_request',
  };
  let retryHint: string | undefined;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const startTime = Date.now();
    const payload = buildLlmRequestPayload(
      feature,
      userInput,
      context,
      config,
      retryHint
    );
    const bodyJson = JSON.stringify(
      enableWebStreaming ? { ...payload, stream: true } : payload
    );

    if (attempt === 1) {
      onStreamEvent?.({
        type: 'stage',
        stage: 'requesting',
        label: `正在连接 ${modelLabel} 解析日程意图…`,
      });
    }

    const transport = await sendCompletionRequest(
      url,
      config.apiKey,
      bodyJson,
      timeoutMs,
      signal,
      enableWebStreaming
        ? { expectStream: true, onStreamEvent }
        : undefined
    );

    if (!transport.ok) {
      const hasImageAttachment = Boolean(context?.imageDataUrl?.trim());
      const isVisionUnsupported =
        hasImageAttachment &&
        transport.reason === 'http_error' &&
        /HTTP\s*400|HTTP\s*422/i.test(transport.message) &&
        /image|vision|multimodal|image_url|content.*array|unsupported.*media|not\s+support.*image|invalid.*content/i.test(
          transport.message
        );

      lastError = {
        ok: false,
        reason: transport.reason,
        message: isVisionUnsupported
          ? '当前所选模型不支持图片/视觉识别（接口返回 400）。请在「设置 → AI 与隐私」切换支持视觉的多模态模型（如 gpt-4o / qwen-vl / gemini / claude 等），或移除截图后直接粘贴通知文字解析。'
          : transport.message,
        step: 'network_request',
      };
      // Retry once only on timeout
      if (transport.reason === 'timeout' && attempt < MAX_ATTEMPTS) {
        onStreamEvent?.({
          type: 'stage',
          stage: 'retrying',
          label: '请求超时，正在自动重试一次…',
        });
        continue;
      }
      return lastError;
    }

    let rawContent = '';
    let reasoningText: string | undefined;

    if (transport.streamed) {
      rawContent = transport.content ?? '';
      reasoningText = transport.reasoningText;
    } else {
      const extracted = extractAssistantMessageContent(transport.bodyText);
      if (!extracted.ok) {
        lastError = {
          ok: false,
          reason: 'invalid_json',
          message: extracted.error,
          step: 'response_parse',
        };
        retryHint = extracted.error;
        if (attempt < MAX_ATTEMPTS) {
          onStreamEvent?.({
            type: 'stage',
            stage: 'retrying',
            label: '响应结构异常，正在自动修正重试…',
          });
          continue;
        }
        return lastError;
      }
      rawContent = extracted.content;
      reasoningText = extracted.reasoningText;
      if (reasoningText) {
        onStreamEvent?.({
          type: 'stage',
          stage: 'reasoning',
          label: '已获取模型推理过程',
        });
        onStreamEvent?.({
          type: 'reasoning_delta',
          text: reasoningText,
        });
      }
    }

    onStreamEvent?.({
      type: 'stage',
      stage: 'validating',
      label: '正在执行本地结构化与规则校验…',
    });

    const parsedJson = parseJsonContent(rawContent);
    if (!parsedJson.ok) {
      lastError = {
        ok: false,
        reason: 'invalid_json',
        message: parsedJson.error,
        step: 'response_parse',
      };
      retryHint = parsedJson.error;
      if (attempt < MAX_ATTEMPTS) {
        onStreamEvent?.({
          type: 'stage',
          stage: 'retrying',
          label: '返回内容未能解析为 JSON，正在自动重试…',
        });
        continue;
      }
      return lastError;
    }

    const validated = validateFeatureResponse(
      feature,
      parsedJson.value,
      userInput
    );
    if (!validated.ok) {
      lastError = {
        ok: false,
        reason: 'schema',
        message: `模型返回结构不符合要求：${validated.error}`,
        step: 'schema_validation',
      };
      retryHint = validated.error;
      if (attempt < MAX_ATTEMPTS) {
        onStreamEvent?.({
          type: 'stage',
          stage: 'retrying',
          label: '字段校验未通过，正在自动修正重试…',
        });
        continue;
      }
      return lastError;
    }

    return {
      ok: true,
      data: validated.data as T,
      fromReplay: false,
      latencyMs: Date.now() - startTime,
      ...(reasoningText ? { reasoningText } : {}),
    };
  }

  return lastError;
}

/**
 * FR-605: Test connectivity and credentials against the configured LLM endpoint.
 */
export async function testLlmConnection(
  config: LlmConfig
): Promise<{ ok: boolean; message: string; latencyMs?: number }> {
  if (config.replayMode) {
    return {
      ok: true,
      message: '当前处于演示回放模式，已使用本地预录响应（未发起网络请求）',
      latencyMs: 0,
    };
  }

  const baseUrl = config.baseUrl.trim();
  if (!/^https?:\/\//i.test(baseUrl)) {
    return {
      ok: false,
      message: '接口地址无效：请输入以 http:// 或 https:// 开头的地址',
    };
  }

  if (!config.apiKey.trim() && !isLocalhostUrl(baseUrl)) {
    return {
      ok: false,
      message: '请先填写 API Key 后再测试连接',
    };
  }

  const url = buildChatCompletionsUrl(baseUrl);
  const timeoutMs = Math.max(
    1_000,
    Math.min(30_000, Math.round(config.timeoutMs || 20_000))
  );
  const bodyJson = JSON.stringify({
    model: config.model.trim() || 'deepseek-chat',
    temperature: 0,
    max_tokens: 16,
    messages: [
      { role: 'system', content: 'You are a connectivity check. Reply with OK.' },
      { role: 'user', content: 'ping' },
    ],
  });

  const startedAt = Date.now();
  const res = await sendCompletionRequest(
    url,
    config.apiKey,
    bodyJson,
    timeoutMs
  );
  const latencyMs = Date.now() - startedAt;

  if (!res.ok) {
    return {
      ok: false,
      message: `连接失败（${res.reason}）：${res.message}`,
      latencyMs,
    };
  }

  const extracted = extractAssistantMessageContent(res.bodyText);
  if (!extracted.ok) {
    return {
      ok: false,
      message: `接口已连通但响应格式异常：${extracted.error}`,
      latencyMs,
    };
  }

  return {
    ok: true,
    message: `连接成功（${config.model} 响应正常，耗时 ${latencyMs} ms）`,
    latencyMs,
  };
}
