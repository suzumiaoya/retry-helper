/**
 * Offline replay response library for LLM semantic layer (FR-313, Q12, AC-06, AC-10).
 * Uses keyword & fuzzy matching rather than fragile exact hashes.
 * Pure TypeScript — zero DOM, zero network.
 */

import {
  addDays,
  combineDateAndTime,
  formatLocalDate,
  formatLocalDateTime,
  getDayOfWeek,
  getWeekMonday,
  minutesToTimeStr,
  parseLocalDateTime,
  timeStrToMinutes,
} from '../dateUtils';
import type {
  AdjustmentAction,
  AdjustmentPlan,
  AiConversationTurn,
  Constraints,
  ConstraintsPatch,
  Course,
  CourseSlot,
  DayOfWeek,
  LlmCallResult,
  LlmFeature,
  ParsedTaskDraft,
  PeriodItem,
  Settings,
  Task,
  TaskPriority,
  TaskSplitItem,
  TaskSplitSuggestion,
  TimePreference,
} from '../types';

export const DEMO_AI_PROMPTS = {
  parse_task: [
    '计组实验二报告，下周五 23:59 前写完，预计 4 小时',
    '操作系统实验报告，这周日晚上前交，大概 2 小时',
    '数据结构二叉树专题复习，3 天后截止，预计 2 小时',
  ],
  parse_adjustment: [
    '周三晚上不行',
    '周四下午没课了',
    '把实验报告提前两天',
    '今晚不想学数学',
  ],
} as const;

export interface CopilotStarterCapsule {
  label: string;
  prompt: string;
}

export const COPILOT_STARTER_CAPSULES: readonly CopilotStarterCapsule[] = [
  {
    label: '校对作息与开学日期',
    prompt:
      '帮我把第一周调到9月初，第一节 8:20 开始，晚上最后一节到 21:30 左右',
  },
  {
    label: '粘贴群通知批量调课',
    prompt:
      '【班群通知】本周四下午计组停课，周五 14:00-16:00 软件工程期中考试；新增任务：软工需求文档初稿，下周四 23:59 前交，预计 3 小时；把每日学习上限调到 5 小时',
  },
  {
    label: '细化课程复习大纲',
    prompt:
      '帮我把数据结构复习计划的备注细化：第1块复习线性表与栈队列，第2块攻克二叉树遍历与BST，第3块刷图论最短路径与拓扑排序',
  },
  {
    label: '加任务并调本周上限',
    prompt:
      '新增任务：计组实验二报告，下周五 23:59 前写完，预计 4 小时；另外周三晚上不行，每日学习上限调到 5 小时',
  },
] as const;

export interface ReplayContext {
  courses?: Course[];
  tasks?: Task[];
  courseSlots?: CourseSlot[];
  settings?: Settings;
  constraints?: Constraints;
  conversationHistory?: AiConversationTurn[];
  imageDataUrl?: string;
  now?: Date;
}

const CN_DIGIT_MAP: Record<string, number> = {
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
};

const CN_WEEKDAY_MAP: Record<string, DayOfWeek> = {
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  日: 7,
  天: 7,
};

const COURSE_ALIAS_LIST: Array<{ keywords: string[]; canonical: string }> = [
  { keywords: ['计组', '计算机组成', '组成原理'], canonical: '计算机组成原理' },
  { keywords: ['数构', '数据结构'], canonical: '数据结构' },
  { keywords: ['操作', '操作系统', 'os'], canonical: '操作系统' },
  { keywords: ['高数', '高等数学', '数学'], canonical: '高等数学' },
  { keywords: ['软工', '软件工程'], canonical: '软件工程' },
  { keywords: ['大英', '大学英语', '英语'], canonical: '大学英语' },
];

function isGibberishOrEmpty(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length < 2) return true;

  // Explicit unparseable / test failure markers
  if (/无法解析|听不懂|乱码|胡言乱语|gibberish|unparseable/i.test(trimmed)) {
    return true;
  }

  // Strip punctuation/whitespace and check meaningful character length
  const meaningful = trimmed.replace(/[\s\p{P}\p{S}]+/gu, '');
  if (meaningful.length < 2) return true;

  // Pure ASCII without Chinese characters: check for keyboard smash or digits-only
  const hasChinese = /[\u4e00-\u9fff]/.test(trimmed);
  if (!hasChinese) {
    if (/^\d+$/.test(meaningful)) return true;
    if (
      /^(asdf|qwer|zxcv|hjkl|uiop|abcd|xxxx|test|aaaa|1234)/i.test(meaningful)
    ) {
      return true;
    }
    // No spaces and mostly consonants / random alpha string
    if (
      /^[a-zA-Z0-9]+$/.test(trimmed) &&
      !/(task|report|exam|study|homework|lab|essay|cancel|wed|thu|math|os|review)/i.test(
        trimmed
      )
    ) {
      return true;
    }
  }

  return false;
}

function parseCnOrArabicInt(token: string): number | null {
  if (/^\d+$/.test(token)) return Number(token);
  if (token in CN_DIGIT_MAP) return CN_DIGIT_MAP[token];
  return null;
}

function matchCourseFromText(
  text: string,
  courses?: Course[]
): { courseId: string | null; courseName: string | null } {
  const lower = text.toLowerCase();

  // Direct match against context courses
  if (courses && courses.length > 0) {
    for (const c of courses) {
      if (text.includes(c.name)) {
        return { courseId: c.id, courseName: c.name };
      }
    }
  }

  // Alias match
  for (const entry of COURSE_ALIAS_LIST) {
    if (entry.keywords.some((kw) => lower.includes(kw))) {
      const matched = courses?.find(
        (c) =>
          c.name.includes(entry.canonical) ||
          entry.keywords.some((kw) => c.name.toLowerCase().includes(kw))
      );
      return {
        courseId: matched?.id ?? null,
        courseName: matched?.name ?? entry.canonical,
      };
    }
  }

  return { courseId: null, courseName: null };
}

function extractEstimatedMinutes(text: string): number | null {
  const hourMatch =
    /(\d+(?:\.\d+)?)\s*(?:个?小时|钟头|h\b|hr)/i.exec(text) ??
    /([一二两三四五六七八九十])\s*个?小时/.exec(text);
  if (hourMatch) {
    const rawVal = hourMatch[1];
    const hours =
      rawVal in CN_DIGIT_MAP ? CN_DIGIT_MAP[rawVal] : Number(rawVal);
    if (Number.isFinite(hours) && hours > 0) {
      const mins = Math.round((hours * 60) / 15) * 15;
      return Math.min(600, Math.max(30, mins));
    }
  }

  const minMatch = /(\d+)\s*(?:分钟|min)/i.exec(text);
  if (minMatch) {
    const mins = Math.round(Number(minMatch[1]) / 15) * 15;
    if (Number.isFinite(mins) && mins > 0) {
      return Math.min(600, Math.max(30, mins));
    }
  }

  return null;
}

function computeNextFridayDeadline(now: Date): string {
  const thisMonday = getWeekMonday(now);
  // Next week's Friday = Monday + 7 + 4 = +11 days
  const nextFriday = addDays(thisMonday, 11);
  return formatLocalDateTime(combineDateAndTime(nextFriday, '23:59'));
}

function extractDeadlineFromText(text: string, now: Date): string {
  const thisMonday = getWeekMonday(now);

  const nextWeekDayMatch = /下(?:周|星期)([一二三四五六日天])/.exec(text);
  if (nextWeekDayMatch) {
    const dow = CN_WEEKDAY_MAP[nextWeekDayMatch[1]];
    const target = addDays(thisMonday, 7 + (dow - 1));
    return formatLocalDateTime(combineDateAndTime(target, '23:59'));
  }

  const thisWeekDayMatch = /(?:这|本)(?:周|星期)([一二三四五六日天])/.exec(text);
  if (thisWeekDayMatch) {
    const dow = CN_WEEKDAY_MAP[thisWeekDayMatch[1]];
    let target = addDays(thisMonday, dow - 1);
    if (target.getTime() < combineDateAndTime(now, '00:00').getTime()) {
      target = addDays(target, 7);
    }
    return formatLocalDateTime(combineDateAndTime(target, '23:59'));
  }

  if (/明天/.test(text)) {
    return formatLocalDateTime(combineDateAndTime(addDays(now, 1), '23:59'));
  }
  if (/后天/.test(text)) {
    return formatLocalDateTime(combineDateAndTime(addDays(now, 2), '23:59'));
  }

  const daysLaterMatch = /(\d+|[一二两三四五六七八九十])\s*天后/.exec(text);
  if (daysLaterMatch) {
    const days = parseCnOrArabicInt(daysLaterMatch[1]) ?? 3;
    return formatLocalDateTime(combineDateAndTime(addDays(now, days), '23:59'));
  }

  // Default: 5 days from now at 23:59
  return formatLocalDateTime(combineDateAndTime(addDays(now, 5), '23:59'));
}

function handleParseTask(
  userInput: string,
  context?: ReplayContext
): LlmCallResult<ParsedTaskDraft> {
  if (isGibberishOrEmpty(userInput)) {
    return {
      ok: false,
      reason: 'replay_miss',
      step: 'replay_match',
      fromReplay: true,
      message: '回放模式无法解析该任务内容，请补充具体任务名称或改用表单填写。',
    };
  }

  const now = context?.now ?? new Date();
  const trimmed = userInput.trim();

  // Primary demo fixture: 计组 / 实验二 / 实验报告
  if (/计组/.test(trimmed) || (/实验/.test(trimmed) && /报告/.test(trimmed))) {
    const courseMatch = matchCourseFromText(
      /计组/.test(trimmed) ? '计算机组成原理' : trimmed,
      context?.courses
    );
    const est = extractEstimatedMinutes(trimmed) ?? 240;
    const deadline = /下(?:周|星期)五/.test(trimmed)
      ? computeNextFridayDeadline(now)
      : /明天|后天|天后|(?:这|本|下)(?:周|星期)/.test(trimmed)
      ? extractDeadlineFromText(trimmed, now)
      : computeNextFridayDeadline(now);

    return {
      ok: true,
      fromReplay: true,
      latencyMs: 95,
      data: {
        title: /计组|实验二/.test(trimmed) ? '计组实验二报告' : '课程实验报告',
        courseId: courseMatch.courseId,
        courseNameHint: courseMatch.courseName ?? '计算机组成原理',
        deadline,
        estimatedMinutes: est,
        splittable: true,
        priority: 'high',
        timePreference: 'any',
        notes: '包含实验原理整理、数据仿真分析与实验总结撰写。',
      },
    };
  }

  // Generic study / homework / exam / paper recognition
  const courseMatch = matchCourseFromText(trimmed, context?.courses);
  const hasTaskSignal =
    /作业|实验|报告|复习|预习|考试|论文|项目|习题|刷题|准备|阅读|写作|草稿|整理|完成|提交|小时|分钟|截止|前|ddl|lab|report|homework|exam|study/i.test(
      trimmed
    ) || courseMatch.courseName !== null;

  if (!hasTaskSignal) {
    return {
      ok: false,
      reason: 'replay_miss',
      step: 'replay_match',
      fromReplay: true,
      message:
        '回放模式未匹配到明确的学习或任务描述，请补充任务类型或截止时间，或直接手动填写表单。',
    };
  }

  const estimatedMinutes = extractEstimatedMinutes(trimmed) ?? 120;
  const deadline = extractDeadlineFromText(trimmed, now);

  let priority: TaskPriority = 'medium';
  if (/紧急|重要|高优|考试|报告|ddl/i.test(trimmed)) {
    priority = 'high';
  } else if (/不急|低优|顺便/.test(trimmed)) {
    priority = 'low';
  }

  let timePreference: TimePreference = 'any';
  if (/仅晚上|晚上做|晚间/.test(trimmed)) {
    timePreference = 'night';
  } else if (/仅白天|白天做|上午|下午/.test(trimmed)) {
    timePreference = 'day';
  }

  // Derive concise title from first clause
  const firstClause = trimmed.split(/[，,。；;]/)[0].trim();
  const title =
    firstClause.length >= 2 && firstClause.length <= 24
      ? firstClause
      : `${courseMatch.courseName ?? '学习'}任务`;

  return {
    ok: true,
    fromReplay: true,
    latencyMs: 85,
    data: {
      title,
      courseId: courseMatch.courseId,
      courseNameHint: courseMatch.courseName,
      deadline,
      estimatedMinutes,
      splittable: estimatedMinutes > 60,
      priority,
      timePreference,
      notes: `由自然语言解析：${trimmed}`,
    },
  };
}

function buildEvenSubtaskDurations(totalMinutes: number): number[] {
  const safeTotal = Math.max(30, Math.round(totalMinutes));

  // Choose 2..4 subtasks with each duration in [30, 90] whenever total <= 360
  let count: number;
  if (safeTotal <= 60) {
    count = 2;
  } else if (safeTotal <= 120) {
    count = 2;
  } else if (safeTotal <= 180) {
    count = 3;
  } else if (safeTotal <= 360) {
    count = 4;
  } else {
    count = Math.min(4, Math.max(2, Math.ceil(safeTotal / 90)));
  }

  // Prefer 15-minute aligned splits that still sum EXACTLY to safeTotal
  const base = Math.floor(safeTotal / count / 15) * 15;
  const clampedBase =
    safeTotal >= count * 30 ? Math.max(30, Math.min(90, base)) : Math.floor(safeTotal / count);

  const durations = Array.from({ length: count }, () => clampedBase);
  let remainder = safeTotal - clampedBase * count;

  // Distribute remainder in 15-min chunks first, keeping blocks <= 90 where possible
  let idx = 0;
  let guard = 0;
  while (remainder >= 15 && guard < 100) {
    if (durations[idx] + 15 <= 90 || safeTotal > count * 90) {
      durations[idx] += 15;
      remainder -= 15;
    }
    idx = (idx + 1) % count;
    guard++;
  }

  // Any sub-15 remainder goes to the first block that stays <= 90 (or last block)
  if (remainder !== 0) {
    const targetIdx = durations.findIndex((d) => d + remainder <= 90);
    durations[targetIdx >= 0 ? targetIdx : count - 1] += remainder;
  }

  return durations;
}

function handleSplitTask(
  userInput: string,
  context?: ReplayContext
): LlmCallResult<TaskSplitSuggestion> {
  const trimmed = userInput.trim();
  if (!trimmed) {
    return {
      ok: false,
      reason: 'replay_miss',
      step: 'replay_match',
      fromReplay: true,
      message: '未提供待拆解的任务信息。',
    };
  }

  let title = '';
  let estimatedMinutes: number | null = null;
  let taskId: string | undefined;

  // Attempt JSON parsing first (LLM callers often serialize task payload as JSON)
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const nestedTask =
        typeof parsed.task === 'object' && parsed.task !== null
          ? (parsed.task as Record<string, unknown>)
          : parsed;

      if (typeof nestedTask.title === 'string') {
        title = nestedTask.title.trim();
      } else if (typeof parsed.originalTitle === 'string') {
        title = parsed.originalTitle.trim();
      }

      const rawMins =
        nestedTask.estimatedMinutes ?? parsed.totalMinutes ?? parsed.minutes;
      if (typeof rawMins === 'number' && Number.isFinite(rawMins) && rawMins > 0) {
        estimatedMinutes = Math.round(rawMins);
      }

      if (typeof nestedTask.id === 'string') {
        taskId = nestedTask.id;
      } else if (typeof parsed.taskId === 'string') {
        taskId = parsed.taskId;
      }
    } catch {
      // Fall through to text parsing
    }
  }

  if (!title) {
    if (isGibberishOrEmpty(trimmed)) {
      return {
        ok: false,
        reason: 'replay_miss',
        step: 'replay_match',
        fromReplay: true,
        message: '回放模式无法识别待拆解的任务内容。',
      };
    }

    // Check if input matches an existing task title in context
    const matchedTask = context?.tasks?.find(
      (t) => trimmed.includes(t.title) || t.title.includes(trimmed)
    );
    if (matchedTask) {
      title = matchedTask.title;
      taskId = matchedTask.id;
      estimatedMinutes = estimatedMinutes ?? matchedTask.estimatedMinutes;
    } else {
      title = trimmed
        .replace(/(\d+(?:\.\d+)?)\s*(?:个?小时|分钟|h|hr|min)/gi, '')
        .replace(/[，,。；;:：]+$/g, '')
        .trim();
      if (!title) title = '学习任务';
    }
  }

  if (estimatedMinutes === null) {
    estimatedMinutes = extractEstimatedMinutes(trimmed) ?? 180;
  }

  const durations = buildEvenSubtaskDurations(estimatedMinutes);

  const stageNames =
    /实验|报告/.test(title)
      ? [
          '梳理实验原理与方案设计',
          '完成核心实验与数据采集',
          '整理波形图表与结果分析',
          '撰写结论与格式终审',
        ]
      : /复习|考试|预习/.test(title)
      ? [
          '梳理章节知识框架',
          '核心例题与重点演练',
          '薄弱环节查漏补缺',
          '综合模拟与错题复盘',
        ]
      : /论文|写作|文档|说明/.test(title)
      ? [
          '查阅资料与拟定提纲',
          '撰写核心主体内容',
          '补充图表与细节润色',
          '全文校对与排版定稿',
        ]
      : [
          '前期资料整理与拆分规划',
          '核心任务实现与推进',
          '重点核对与细节完善',
          '最终检查与收尾整理',
        ];

  const subtasks: TaskSplitItem[] = durations.map((mins, idx) => ({
    title: `${title} · ${stageNames[idx] ?? `阶段 ${idx + 1}`}`,
    estimatedMinutes: mins,
    notes: `第 ${idx + 1}/${durations.length} 阶段专注块`,
  }));

  return {
    ok: true,
    fromReplay: true,
    latencyMs: 90,
    data: {
      taskId,
      originalTitle: title,
      totalMinutes: estimatedMinutes,
      subtasks,
      rationale: `已将「${title}」拆分为 ${subtasks.length} 个子块，总耗时精确保持 ${estimatedMinutes} 分钟，便于穿插排入日程空档。`,
    },
  };
}

function buildCustomPeriods(options: {
  morningStart: string;
  afternoonStart: string;
  eveningStart: string;
  classMinutes: number;
  smallBreak: number;
  bigBreak: number;
}): PeriodItem[] {
  const {
    morningStart,
    afternoonStart,
    eveningStart,
    classMinutes,
    smallBreak,
    bigBreak,
  } = options;
  const periods: PeriodItem[] = [];

  const pushBlock = (
    startPeriod: number,
    count: number,
    blockStartStr: string,
    breakAfterSecond: number
  ) => {
    let cursor = timeStrToMinutes(blockStartStr);
    for (let i = 0; i < count; i++) {
      const start = cursor;
      const end = start + classMinutes;
      periods.push({
        period: startPeriod + i,
        startTime: minutesToTimeStr(start),
        endTime: minutesToTimeStr(end),
      });
      const gap = i === 1 ? breakAfterSecond : smallBreak;
      cursor = end + gap;
    }
  };

  pushBlock(1, 4, morningStart, bigBreak);
  pushBlock(5, 4, afternoonStart, bigBreak);
  pushBlock(9, 3, eveningStart, smallBreak);
  return periods;
}

function extractIsoDateFromText(text: string, fallbackYear: number): string | null {
  const fullMatch = /(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?/.exec(text);
  if (fullMatch) {
    const y = Number(fullMatch[1]);
    const m = String(Number(fullMatch[2])).padStart(2, '0');
    const d = String(Number(fullMatch[3])).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const mdMatch = /(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?/.exec(text);
  if (mdMatch) {
    const m = String(Number(mdMatch[1])).padStart(2, '0');
    const d = String(Number(mdMatch[2])).padStart(2, '0');
    return `${fallbackYear}-${m}-${d}`;
  }
  return null;
}

function handleParseAdjustment(
  userInput: string,
  context?: ReplayContext
): LlmCallResult<AdjustmentPlan> {
  const rejectMsg =
    '无法理解该调整指令，请换一种具体表述（如“周三晚上不行”或“把报告提前两天”）';

  const trimmed = userInput.trim();
  const hasImage = Boolean(context?.imageDataUrl?.trim());
  const now = context?.now ?? new Date();
  const currentWeek = context?.settings?.currentWeek ?? 10;
  const history = context?.conversationHistory ?? [];

  if (!hasImage && isGibberishOrEmpty(userInput)) {
    return {
      ok: false,
      reason: 'replay_miss',
      step: 'replay_match',
      fromReplay: true,
      message: rejectMsg,
    };
  }

  // Combine history user utterances when answering a multi-turn clarification
  const priorAssistantAskedSchedule = history.some(
    (t) =>
      t.role === 'assistant' &&
      /第一周|开学|节次|每节课|午休|作息/.test(t.text)
  );
  const combinedHistoryText = [
    ...history.filter((t) => t.role === 'user').map((t) => t.text),
    trimmed,
  ].join('\n');

  // --------------------------------------------------------------------------
  // Replay Scenario ②: Multi-turn clarification for semester start + periods
  // --------------------------------------------------------------------------
  const asksScheduleCalibration =
    /作息|节次|第一节|最后一节|第一周|开学日期|调作息|上下课时间/.test(
      trimmed
    ) || priorAssistantAskedSchedule;

  if (asksScheduleCalibration) {
    const explicitDate = extractIsoDateFromText(
      combinedHistoryText,
      now.getFullYear()
    );
    const durationMatch = /每节(?:课)?\s*(\d{2})\s*分钟|(\d{2})\s*分钟\s*[/每]?\s*节/.exec(
      combinedHistoryText
    );
    const classMinutes = durationMatch
      ? Number(durationMatch[1] ?? durationMatch[2])
      : null;

    // Turn 1: Missing exact term start date or period duration -> return need_clarification!
    if (!priorAssistantAskedSchedule && (!explicitDate || !classMinutes)) {
      const questions: string[] = [];
      if (!explicitDate) {
        questions.push(
          '本学期第一周周一具体是哪一天？（例如 2026-09-07 或 9月7日）'
        );
      }
      if (!classMinutes) {
        questions.push(
          '每节课是多少分钟、小课间与大课间分别几分钟？（例如 45 分钟/节，小课间 10 分钟、大课间 20 分钟）'
        );
      }
      if (!/午休|下午\s*\d|晚课|晚上\s*\d/.test(combinedHistoryText)) {
        questions.push('下午和晚上的第一节分别几点开始？（例如下午 14:00、晚上 19:00）');
      }

      const draftActions: AdjustmentAction[] = [];
      if (explicitDate) {
        draftActions.push({
          type: 'update_term_start',
          termStartDate: explicitDate,
          alignToMonday: true,
          summary: `将第一周开学日期设为 ${explicitDate}`,
        });
      }

      return {
        ok: true,
        fromReplay: true,
        latencyMs: 95,
        data: {
          status: 'need_clarification',
          understood: true,
          rawInput: trimmed,
          explanation:
            '已理解你需要校对第一周开学日期与节次作息表，但为避免排课出现误差，请先补充以下关键细节：',
          actions: draftActions,
          questions: questions.slice(0, 3),
        },
      };
    }

    // Turn 2 (or fully specified single turn): build exact term start + period table
    const resolvedDate = explicitDate ?? `${now.getFullYear()}-09-07`;
    const resolvedDuration =
      classMinutes && classMinutes >= 30 && classMinutes <= 90
        ? classMinutes
        : 45;
    const morningMatch = /(?:第一节|上午|早上)\s*(\d{1,2}:\d{2})/.exec(
      combinedHistoryText
    );
    const afternoonMatch = /下午\s*(?:第一节)?\s*(\d{1,2}:\d{2})/.exec(
      combinedHistoryText
    );
    const eveningMatch = /(?:晚上|晚课)\s*(?:第一节)?\s*(\d{1,2}:\d{2})/.exec(
      combinedHistoryText
    );
    const smallBreakMatch = /小?课间\s*(\d{1,2})\s*分钟/.exec(
      combinedHistoryText
    );
    const bigBreakMatch = /大课间\s*(\d{1,2})\s*分钟/.exec(combinedHistoryText);

    const morningStart = morningMatch ? morningMatch[1] : '08:20';
    const afternoonStart = afternoonMatch ? afternoonMatch[1] : '14:00';
    const eveningStart = eveningMatch ? eveningMatch[1] : '19:00';
    const smallBreak = smallBreakMatch ? Number(smallBreakMatch[1]) : 10;
    const bigBreak = bigBreakMatch ? Number(bigBreakMatch[1]) : 20;

    const periods = buildCustomPeriods({
      morningStart,
      afternoonStart,
      eveningStart,
      classMinutes: resolvedDuration,
      smallBreak,
      bigBreak,
    });
    const lastPeriod = periods[periods.length - 1];

    const scheduleActions: AdjustmentAction[] = [
      {
        type: 'update_term_start',
        termStartDate: resolvedDate,
        alignToMonday: true,
        summary: `更新开学第一周起始日期为 ${resolvedDate}（自动对齐周一）`,
      },
      {
        type: 'update_periods',
        periods,
        summary: `重算 ${periods.length} 节作息表（${periods[0].startTime}–${lastPeriod.endTime}，每节 ${resolvedDuration} 分钟）`,
      },
    ];

    return {
      ok: true,
      fromReplay: true,
      latencyMs: 105,
      data: {
        status: 'ready',
        understood: true,
        rawInput: trimmed,
        explanation: `已结合你的补充信息生成完整的学期第一周日期与 ${periods.length} 节作息时间表，确认后将一次性原子生效。`,
        actions: scheduleActions,
      },
    };
  }

  // --------------------------------------------------------------------------
  // Replay Scenario ③: Study syllabus notes annotation
  // --------------------------------------------------------------------------
  if (/复习大纲|复习备注|细化|学习备注|备注细化|知识点/.test(trimmed)) {
    const courseMatch = matchCourseFromText(trimmed, context?.courses);
    const targetCourseName = courseMatch.courseName ?? '数据结构';
    const targetCourseId = courseMatch.courseId ?? 'course-ds';

    // Try extracting "第N块..." segments from input, else use structured defaults
    const extractedItems: Array<{
      blockIndex: number;
      titleHint?: string;
      notes: string;
    }> = [];
    const segRegex = /第\s*(\d+|[一二三四五])\s*块[：:、\s]*([^，,；;。\n]+)/g;
    let segMatch: RegExpExecArray | null;
    while ((segMatch = segRegex.exec(trimmed)) !== null) {
      const idx = parseCnOrArabicInt(segMatch[1]) ?? extractedItems.length + 1;
      const content = segMatch[2].trim();
      if (content) {
        extractedItems.push({
          blockIndex: idx,
          titleHint: `第${idx}块`,
          notes: content,
        });
      }
    }

    const items =
      extractedItems.length > 0
        ? extractedItems
        : [
            {
              blockIndex: 1,
              titleHint: '线性表与栈队列',
              notes: '重点梳理链表指针操作、栈与队列典型应用及时间复杂度分析',
            },
            {
              blockIndex: 2,
              titleHint: '二叉树与BST',
              notes: '复习前中后序遍历、二叉搜索树插入删除与平衡树旋转',
            },
            {
              blockIndex: 3,
              titleHint: '图论专题',
              notes: '精练 Dijkstra 最短路径、Prim/Kruskal 最小生成树与拓扑排序',
            },
          ];

    return {
      ok: true,
      fromReplay: true,
      latencyMs: 90,
      data: {
        status: 'ready',
        understood: true,
        rawInput: trimmed,
        explanation: `已为《${targetCourseName}》生成 ${items.length} 条复习大纲备注细化建议，请勾选确认应用。`,
        actions: [
          {
            type: 'annotate_study_notes',
            courseId: targetCourseId,
            courseName: targetCourseName,
            items,
            summary: `细化《${targetCourseName}》${items.length} 个复习块的章节重点备注`,
          },
        ],
      },
    };
  }

  const actions: AdjustmentAction[] = [];

  // --------------------------------------------------------------------------
  // Replay Scenario ① & Unified Compound Parsing (notice + task + constraints + schedule)
  // --------------------------------------------------------------------------

  // A. Image screenshot fallback in replay mode (when user uploads a screenshot with minimal/empty text)
  if (hasImage && trimmed.length < 6) {
    const friDate = addDays(getWeekMonday(now), 4);
    const friStr = formatLocalDate(friDate);
    actions.push(
      {
        type: 'add_fixed_event',
        title: '软件工程期中考试（截图识别）',
        eventType: 'exam',
        startTime: `${friStr}T14:00:00`,
        endTime: `${friStr}T16:00:00`,
        courseId:
          context?.courses?.find((c) => c.name.includes('软件工程'))?.id ??
          'course-se',
        summary: `从截图识别新增考试：软件工程期中考试（${friStr} 14:00–16:00）`,
      },
      {
        type: 'create_task',
        title: '软件工程期中复习提纲整理',
        courseId:
          context?.courses?.find((c) => c.name.includes('软件工程'))?.id ??
          'course-se',
        courseNameHint: '软件工程',
        deadline: `${friStr}T12:00:00`,
        estimatedMinutes: 120,
        splittable: true,
        priority: 'high',
        timePreference: 'any',
        notes: '由教务/群通知截图自动提取的考前准备任务',
        subtasks: [
          { title: '软件工程期中复习 · 需求与用例图复盘', estimatedMinutes: 60 },
          { title: '软件工程期中复习 · 架构与真题演练', estimatedMinutes: 60 },
        ],
        summary: '新增任务「软件工程期中复习提纲整理」（预计 120 分钟，拆为 2 块）',
      }
    );
  }

  // 1. "周三晚" / "周三晚上不行" (and other weekday evening unavailability)
  const wedEveningMatch =
    /(?:周三|星期三)\s*晚/.test(trimmed) ||
    (/(?:周三|星期三)/.test(trimmed) &&
      /不行|没空|有事|不可用|占满/.test(trimmed));
  if (wedEveningMatch) {
    actions.push({
      type: 'add_unavailable',
      label: '周三晚不可用',
      dayOfWeek: 3,
      date: null,
      startTime: '18:00',
      endTime: '22:00',
      summary: '新增不可用时段：每周三 18:00–22:00',
    });
  } else {
    // Generalized weekday unavailable pattern (e.g. "周五晚上不行", "周二下午有事")
    const generalUnavail =
      /(?:周|星期)([一二三四五六日天])\s*(上午|下午|晚上|晚)?.*?(不行|没空|有事|不可用)/.exec(
        trimmed
      );
    if (generalUnavail && !/没课|停课/.test(trimmed)) {
      const dow = CN_WEEKDAY_MAP[generalUnavail[1]];
      const period = generalUnavail[2] ?? '晚上';
      const [startTime, endTime] =
        period === '上午'
          ? ['08:00', '12:00']
          : period === '下午'
            ? ['14:00', '18:00']
            : ['18:00', '22:00'];
      actions.push({
        type: 'add_unavailable',
        label: `周${generalUnavail[1]}${period}不可用`,
        dayOfWeek: dow,
        date: null,
        startTime,
        endTime,
        summary: `新增不可用时段：每周${generalUnavail[1]} ${startTime}–${endTime}`,
      });
    }
  }

  // 2. "周四下午没课" / "周四下午停课" (and general course cancellation in group notices)
  if (/(?:周四|星期四)\s*下午.*?(?:没课|停课|取消|放假)/.test(trimmed)) {
    const thuDate = addDays(getWeekMonday(now), 3);
    const thuAfternoonSlot = context?.courseSlots?.find(
      (s) =>
        s.dayOfWeek === 4 &&
        s.startPeriod >= 5 &&
        s.startPeriod <= 8 &&
        s.weeks.includes(currentWeek)
    );
    const matchedCourse = thuAfternoonSlot
      ? context?.courses?.find((c) => c.id === thuAfternoonSlot.courseId)
      : undefined;

    actions.push({
      type: 'cancel_course_slot',
      courseSlotId: thuAfternoonSlot?.id,
      courseName: matchedCourse?.name ?? '计算机组成原理',
      dayOfWeek: 4,
      date: formatLocalDate(thuDate),
      startTime: '14:00',
      endTime: '17:40',
      week: currentWeek,
      scope: 'this_week',
      summary: `取消本周（第 ${currentWeek} 周）周四下午的《${
        matchedCourse?.name ?? '计算机组成原理'
      }》，释放空档`,
    });
  }

  // 2b. Exam / Makeup / Reschedule fixed event in group notices (e.g. "周五 14:00-16:00 软件工程期中考试")
  const examOrMakeupMatch =
    /(?:(下)?(?:周|星期)([一二三四五六日天]))?\s*(\d{1,2}:\d{2})\s*[-–~到至]\s*(\d{1,2}:\d{2})\s*([^，,。；;\n]{2,24}(?:考试|补课|调课|测验|答辩))/.exec(
      trimmed
    );
  if (examOrMakeupMatch) {
    const isNextWeek = Boolean(examOrMakeupMatch[1]);
    const dow = examOrMakeupMatch[2]
      ? CN_WEEKDAY_MAP[examOrMakeupMatch[2]]
      : 5;
    const startHHmm = examOrMakeupMatch[3].padStart(5, '0');
    const endHHmm = examOrMakeupMatch[4].padStart(5, '0');
    const title = examOrMakeupMatch[5].trim();
    const targetDate = addDays(
      getWeekMonday(now),
      (isNextWeek ? 7 : 0) + (dow - 1)
    );
    const dateStr = formatLocalDate(targetDate);
    const courseMatch = matchCourseFromText(title, context?.courses);
    const eventType = /考试|测验/.test(title)
      ? 'exam'
      : /补课/.test(title)
        ? 'makeup'
        : 'reschedule';

    actions.push({
      type: 'add_fixed_event',
      title,
      eventType,
      startTime: `${dateStr}T${startHHmm}:00`,
      endTime: `${dateStr}T${endHHmm}:00`,
      courseId: courseMatch.courseId,
      summary: `新增固定事件「${title}」（${dateStr} ${startHHmm}–${endHHmm}）`,
    });
  }

  // 3. "提前两天" / "提前2天" / "把实验报告提前两天" / "推迟两天"
  const shiftMatch =
    /(提前|推迟|延后)\s*(\d+|[一二两三四五六七])\s*天/.exec(trimmed);
  if (shiftMatch) {
    const isAdvance = shiftMatch[1] === '提前';
    const rawDays = parseCnOrArabicInt(shiftMatch[2]) ?? 2;
    const deltaDays = isAdvance ? -rawDays : rawDays;

    const activeTasks = (context?.tasks ?? []).filter(
      (t) => t.status !== 'completed' && t.status !== 'abandoned' && !t.isContainer
    );
    const taskKeywords = ['实验报告', '报告', '实验', '作业', '习题', '说明', '文档', '论文', '写作', '复习'];
    const scoreTask = (t: Task): number => {
      if (trimmed.includes(t.title)) return 100;
      let score = 0;
      for (const kw of taskKeywords) {
        if (trimmed.includes(kw) && t.title.includes(kw)) {
          score += kw.length * 4;
        }
      }
      for (let i = 0; i < t.title.length - 1; i++) {
        const bigram = t.title.slice(i, i + 2);
        if (trimmed.includes(bigram)) {
          score += 3;
        }
      }
      return score;
    };

    let matchedTask: Task | undefined;
    let bestScore = 0;
    for (const t of activeTasks) {
      const s = scoreTask(t);
      if (s > bestScore) {
        bestScore = s;
        matchedTask = t;
      }
    }
    if (!matchedTask) {
      matchedTask = activeTasks.find((t) => Boolean(t.deadline)) ?? activeTasks[0];
    }

    const baseDeadline = matchedTask?.deadline
      ? parseLocalDateTime(matchedTask.deadline)
      : combineDateAndTime(addDays(now, 5), '23:59');
    const newDeadline = formatLocalDateTime(addDays(baseDeadline, deltaDays));
    const displayTitle = matchedTask?.title ?? '实验报告';

    actions.push({
      type: 'update_task',
      taskId: matchedTask?.id,
      taskTitleHint: displayTitle,
      patch: {
        deadline: newDeadline,
      },
      summary: `将任务「${displayTitle}」的截止时间${
        isAdvance ? '提前' : '推迟'
      } ${rawDays} 天至 ${newDeadline.slice(0, 16).replace('T', ' ')}`,
    });
  }

  // 4. "今晚不想学数学" / "不想学"
  if (/不想学|今晚休息|今晚不学/.test(trimmed)) {
    const todayStr = formatLocalDate(now);
    const courseMatch = matchCourseFromText(trimmed, context?.courses);
    const label = courseMatch.courseName
      ? `今晚暂不学${courseMatch.courseName}`
      : '今晚休息不可用';

    actions.push({
      type: 'add_unavailable',
      label,
      dayOfWeek: null,
      date: todayStr,
      startTime: '19:00',
      endTime: '22:00',
      summary: `新增今晚不可用时段：${todayStr} 19:00–22:00（${label}）`,
    });
  }

  // 5. Constraints update (e.g. "每日学习上限调到5小时", "单块最长90分钟", "块间休息20分钟")
  const constraintsPatch: ConstraintsPatch = {};
  const constraintsNotes: string[] = [];

  const dailyCapHoursMatch =
    /(?:每日|每天|单日)(?:学习)?上限[^\d一二三四五六七八九十]{0,6}(\d+(?:\.\d+)?|[一二两三四五六七八九十])\s*个?小时/.exec(
      trimmed
    );
  const dailyCapMinsMatch =
    /(?:每日|每天|单日)(?:学习)?上限[^\d]{0,6}(\d{2,3})\s*分钟/.exec(trimmed);
  if (dailyCapHoursMatch) {
    const rawVal = dailyCapHoursMatch[1];
    const hours =
      rawVal in CN_DIGIT_MAP ? CN_DIGIT_MAP[rawVal] : Number(rawVal);
    if (Number.isFinite(hours) && hours >= 1 && hours <= 16) {
      const mins = Math.round(hours * 60);
      constraintsPatch.maxDailyMinutes = mins;
      constraintsNotes.push(`每日上限 → ${hours} 小时（${mins} 分钟）`);
    }
  } else if (dailyCapMinsMatch) {
    const mins = Number(dailyCapMinsMatch[1]);
    if (mins >= 60 && mins <= 960) {
      constraintsPatch.maxDailyMinutes = mins;
      constraintsNotes.push(`每日上限 → ${mins} 分钟`);
    }
  }

  const breakMatch = /休息(?:间隔)?[^\d]{0,4}(\d{1,3})\s*分钟/.exec(trimmed);
  if (breakMatch) {
    const mins = Number(breakMatch[1]);
    if (mins >= 0 && mins <= 120) {
      constraintsPatch.breakMinutes = mins;
      constraintsNotes.push(`块间休息 → ${mins} 分钟`);
    }
  }

  if (Object.keys(constraintsPatch).length > 0) {
    actions.push({
      type: 'update_constraints',
      patch: constraintsPatch,
      summary: `更新排程约束：${constraintsNotes.join('，')}`,
    });
  }

  // 6. Unified task creation (e.g. "新增任务：..." or direct task description in unified bar)
  const explicitTaskClause =
    /(?:新增任务|新建任务|加个任务|添加任务|顺便建一个)[：:\s“"]*([^；;。\n]+)/.exec(
      trimmed
    );
  const isStandaloneTaskRequest =
    actions.length === 0 &&
    !shiftMatch &&
    /作业|实验|报告|论文|文档|复习|习题|草稿/.test(trimmed) &&
    /小时|分钟|截止|前|交|写完|完成/.test(trimmed);

  if (explicitTaskClause || isStandaloneTaskRequest) {
    const taskClause = explicitTaskClause ? explicitTaskClause[1] : trimmed;
    const taskParsed = handleParseTask(taskClause, context);
    if (taskParsed.ok) {
      const draft = taskParsed.data;
      // Clean title if clause contained trailing punctuation/constraints
      const cleanTitle = draft.title
        .replace(/[”"']+/g, '')
        .replace(/预计.*$/, '')
        .trim();
      const finalTitle = cleanTitle || draft.title;
      const shouldSplit = draft.estimatedMinutes >= 120;
      const subtasks = shouldSplit
        ? (() => {
            const splitRes = handleSplitTask(
              JSON.stringify({
                title: finalTitle,
                estimatedMinutes: draft.estimatedMinutes,
              }),
              context
            );
            return splitRes.ok ? splitRes.data.subtasks : undefined;
          })()
        : undefined;

      actions.push({
        type: 'create_task',
        title: finalTitle,
        courseId: draft.courseId ?? null,
        courseNameHint: draft.courseNameHint ?? null,
        deadline: draft.deadline ?? null,
        estimatedMinutes: draft.estimatedMinutes,
        splittable: draft.splittable,
        priority: draft.priority,
        timePreference: draft.timePreference,
        notes: draft.notes,
        ...(subtasks ? { subtasks } : {}),
        summary: subtasks
          ? `新建任务「${finalTitle}」（预计 ${draft.estimatedMinutes} 分钟，含 ${subtasks.length} 个子块）`
          : `新建任务「${finalTitle}」（预计 ${draft.estimatedMinutes} 分钟）`,
      });
    }
  }

  if (actions.length === 0) {
    return {
      ok: false,
      reason: 'replay_miss',
      step: 'replay_match',
      fromReplay: true,
      message: rejectMsg,
    };
  }

  // Ensure getDayOfWeek import stays available if needed by future extensions
  void getDayOfWeek;

  return {
    ok: true,
    fromReplay: true,
    latencyMs: 90,
    data: {
      status: 'ready',
      understood: true,
      rawInput: trimmed,
      explanation: `已解析为 ${actions.length} 项结构化变更，请勾选核对后一次性原子应用。`,
      actions,
    },
  };
}

/**
 * Match a replay response for the given LLM feature using fuzzy keyword rules.
 * Never performs network I/O.
 */
export function matchReplayResponse(
  feature: LlmFeature,
  userInput: string,
  context?: ReplayContext
): LlmCallResult<unknown> {
  switch (feature) {
    case 'parse_task':
      return handleParseTask(userInput, context);
    case 'split_task':
      return handleSplitTask(userInput, context);
    case 'parse_adjustment':
      return handleParseAdjustment(userInput, context);
    case 'explain':
      return {
        ok: true,
        fromReplay: true,
        latencyMs: 40,
        data: {
          explanation:
            '该排程块由规则求解器按截止紧迫度、优先级与空档完整度确定性生成，严格满足全部硬约束。',
        },
      };
  }
}
