/**
 * Dynamic demo dataset generator (FR-603, Q6, Q12, AC-12).
 * All dates are generated relative to `now` so the demo stays fresh on any presentation date.
 * Pure TypeScript — zero DOM, zero network.
 */

import {
  addDays,
  combineDateAndTime,
  formatLocalDate,
  formatLocalDateTime,
  getWeekMonday,
} from '../dateUtils';
import {
  COURSE_COLOR_PALETTE,
  DEFAULT_CONSTRAINTS,
  DEFAULT_PERIODS,
  DEFAULT_SETTINGS,
  DEFAULT_UI_PREFERENCES,
  type AppState,
  type Block,
  type Constraints,
  type Course,
  type CourseSlot,
  type FixedEvent,
  type Settings,
  type StudyProfile,
  type Task,
} from '../types';

const DEMO_CURRENT_WEEK = 10;

function rangeWeeks(start: number, end: number, step = 1): number[] {
  const out: number[] = [];
  for (let w = start; w <= end; w += step) {
    out.push(w);
  }
  return out;
}

/**
 * Create a complete, constraint-valid demo AppState anchored dynamically to `now`.
 *
 * - Sets `termStartDate` so the current Monday-anchored week is Week 10.
 * - 6 CS courses with distinct palette colors, realistic CourseSlots (including odd/even weeks
 *   and a Thursday afternoon class for the "周四下午没课了" scenario).
 * - StudyProfile enabled for 《数据结构》: exam in 2 days, target 30h (1800m), familiarity 'normal' (0.5),
 *   maxWeeklyBlocks 4, weeksBeforeExam 4, plus 4h (240m) completed study task/blocks -> remaining = 11h (660m),
 *   guaranteeing a visible coverage gap (> 0) at any hour of day that shrinks when clicking "+1h daily limit".
 * - 5 realistic tasks (completed, scheduled, pending) + pre-built non-overlapping confirmed blocks
 *   (including 2 blocks on Wednesday evening so "周三晚上不行" triggers visible local rescheduling).
 * - Includes 1 daily lunch unavailable slot (12:00–13:30).
 */
export function createDemoState(now: Date = new Date()): AppState {
  const currentWeekMonday = getWeekMonday(now);
  const termStart = addDays(currentWeekMonday, -(DEMO_CURRENT_WEEK - 1) * 7);
  const prevWeekMonday = addDays(currentWeekMonday, -7);
  const nextWeekMonday = addDays(currentWeekMonday, 7);

  const settings: Settings = {
    ...DEFAULT_SETTINGS,
    termStartDate: formatLocalDate(termStart),
    currentWeek: DEMO_CURRENT_WEEK,
    currentWeekOverride: null,
    periods: DEFAULT_PERIODS.map((p) => ({ ...p })),
  };

  const constraints: Constraints = {
    ...DEFAULT_CONSTRAINTS,
    unavailableSlots: DEFAULT_CONSTRAINTS.unavailableSlots.map((u) => ({ ...u })),
  };

  const courses: Course[] = [
    {
      id: 'course-ds',
      name: '数据结构',
      color: COURSE_COLOR_PALETTE[0],
      weeklyHours: 4,
      studyProfileId: 'course-ds',
    },
    {
      id: 'course-co',
      name: '计算机组成原理',
      color: COURSE_COLOR_PALETTE[1],
      weeklyHours: 4,
      studyProfileId: null,
    },
    {
      id: 'course-os',
      name: '操作系统',
      color: COURSE_COLOR_PALETTE[2],
      weeklyHours: 4,
      studyProfileId: null,
    },
    {
      id: 'course-math',
      name: '高等数学',
      color: COURSE_COLOR_PALETTE[3],
      weeklyHours: 4,
      studyProfileId: null,
    },
    {
      id: 'course-se',
      name: '软件工程',
      color: COURSE_COLOR_PALETTE[4],
      weeklyHours: 3,
      studyProfileId: null,
    },
    {
      id: 'course-eng',
      name: '大学英语',
      color: COURSE_COLOR_PALETTE[5],
      weeklyHours: 3,
      studyProfileId: null,
    },
  ];

  const allWeeks1to16 = rangeWeeks(1, 16);
  const oddWeeks1to15 = rangeWeeks(1, 15, 2);
  const evenWeeks2to16 = rangeWeeks(2, 16, 2);
  const multiSegmentWeeks = [1, 2, 3, 4, 5, 7, 9, 11, 13, 15];

  const courseSlots: CourseSlot[] = [
    // 数据结构: Mon 1-2, Wed 3-4
    {
      id: 'slot-ds-mon',
      courseId: 'course-ds',
      dayOfWeek: 1,
      startPeriod: 1,
      endPeriod: 2,
      weeks: [...allWeeks1to16],
      teacher: '张明',
      location: '教三-201',
    },
    {
      id: 'slot-ds-wed',
      courseId: 'course-ds',
      dayOfWeek: 3,
      startPeriod: 3,
      endPeriod: 4,
      weeks: [...allWeeks1to16],
      teacher: '张明',
      location: '教三-201',
    },
    // 计算机组成原理: Tue 1-2, Thu 5-6 (Thu afternoon for "周四下午没课了"!)
    {
      id: 'slot-co-tue',
      courseId: 'course-co',
      dayOfWeek: 2,
      startPeriod: 1,
      endPeriod: 2,
      weeks: [...allWeeks1to16],
      teacher: '李华',
      location: '信工楼-402',
    },
    {
      id: 'slot-co-thu',
      courseId: 'course-co',
      dayOfWeek: 4,
      startPeriod: 5,
      endPeriod: 6,
      weeks: [...allWeeks1to16],
      teacher: '李华',
      location: '信工楼-402',
    },
    // 操作系统: Mon 5-6 (odd), Tue 5-6 (even), Fri 1-2 (all)
    {
      id: 'slot-os-mon-odd',
      courseId: 'course-os',
      dayOfWeek: 1,
      startPeriod: 5,
      endPeriod: 6,
      weeks: [...oddWeeks1to15],
      teacher: '王磊',
      location: '教二-105',
    },
    {
      id: 'slot-os-tue-even',
      courseId: 'course-os',
      dayOfWeek: 2,
      startPeriod: 5,
      endPeriod: 6,
      weeks: [...evenWeeks2to16],
      teacher: '王磊',
      location: '教二-105',
    },
    {
      id: 'slot-os-fri',
      courseId: 'course-os',
      dayOfWeek: 5,
      startPeriod: 1,
      endPeriod: 2,
      weeks: [...allWeeks1to16],
      teacher: '王磊',
      location: '教二-105',
    },
    // 高等数学: Mon 3-4, Thu 1-2
    {
      id: 'slot-math-mon',
      courseId: 'course-math',
      dayOfWeek: 1,
      startPeriod: 3,
      endPeriod: 4,
      weeks: [...allWeeks1to16],
      teacher: '赵敏',
      location: '主楼-301',
    },
    {
      id: 'slot-math-thu',
      courseId: 'course-math',
      dayOfWeek: 4,
      startPeriod: 1,
      endPeriod: 2,
      weeks: [...allWeeks1to16],
      teacher: '赵敏',
      location: '主楼-301',
    },
    // 软件工程: Wed 5-6, Fri 5-6 (even)
    {
      id: 'slot-se-wed',
      courseId: 'course-se',
      dayOfWeek: 3,
      startPeriod: 5,
      endPeriod: 6,
      weeks: [...allWeeks1to16],
      teacher: '陈刚',
      location: '软件楼-208',
    },
    {
      id: 'slot-se-fri-even',
      courseId: 'course-se',
      dayOfWeek: 5,
      startPeriod: 5,
      endPeriod: 6,
      weeks: [...evenWeeks2to16],
      teacher: '陈刚',
      location: '软件楼-208',
    },
    // 大学英语: Tue 3-4, Thu 3-4 (multi-segment + odd)
    {
      id: 'slot-eng-tue',
      courseId: 'course-eng',
      dayOfWeek: 2,
      startPeriod: 3,
      endPeriod: 4,
      weeks: [...allWeeks1to16],
      teacher: '林芳',
      location: '外语楼-102',
    },
    {
      id: 'slot-eng-thu-multi',
      courseId: 'course-eng',
      dayOfWeek: 4,
      startPeriod: 3,
      endPeriod: 4,
      weeks: [...multiSegmentWeeks],
      teacher: '林芳',
      location: '外语楼-102',
    },
  ];

  // Exam date for 《数据结构》: 2 days from `now` so remaining 11h exceeds 2-day capped capacity
  // (<= 2 * 6h * 0.8 = 9.6h), guaranteeing a visible gap for AC-12 Step 6 at any time of day.
  const dsExamDate = addDays(now, 2);
  const dsExamDateStr = formatLocalDate(dsExamDate);

  const studyProfiles: Record<string, StudyProfile> = {
    'course-ds': {
      courseId: 'course-ds',
      examDate: dsExamDateStr,
      targetMinutes: 1800, // 30h
      familiarity: 'normal', // coeff = 0.5 -> 1800 * 0.5 = 900m; minus 240m invested = 660m (11h)
      maxWeeklyBlocks: 4,
      enabled: true,
      weeksBeforeExam: 4,
    },
  };

  const fixedEvents: FixedEvent[] = [
    {
      id: 'fixed-ds-exam',
      title: '数据结构期末考试',
      type: 'exam',
      startTime: formatLocalDateTime(combineDateAndTime(dsExamDate, '09:00')),
      endTime: formatLocalDateTime(combineDateAndTime(dsExamDate, '11:00')),
      allDay: false,
      source: 'study',
      courseId: 'course-ds',
    },
  ];

  const dt = (baseMonday: Date, dayOffset: number, timeStr: string): string =>
    formatLocalDateTime(combineDateAndTime(addDays(baseMonday, dayOffset), timeStr));

  // 5 realistic tasks: 1 completed (4h DS study), 3 scheduled, 1 pending
  const tasks: Task[] = [
    {
      id: 'task-ds-completed',
      title: '数据结构 · 树与图专题复习',
      courseId: 'course-ds',
      deadline: dt(prevWeekMonday, 6, '23:59'),
      estimatedMinutes: 240,
      splittable: true,
      priority: 'high',
      timePreference: 'any',
      notes: '已完成二叉树遍历、最短路径与最小生成树梳理',
      status: 'completed',
      source: 'study',
      parentTaskId: null,
      actualMinutes: 240,
      studyBlockType: 'review',
      targetWeek: DEMO_CURRENT_WEEK - 1,
    },
    {
      id: 'task-se-spec',
      title: '软件工程需求规格说明书',
      courseId: 'course-se',
      deadline: dt(currentWeekMonday, 6, '23:59'),
      estimatedMinutes: 180,
      splittable: true,
      priority: 'high',
      timePreference: 'any',
      notes: '整理用例图、状态机与验收标准表格',
      status: 'scheduled',
      source: 'manual',
      parentTaskId: null,
      actualMinutes: null,
    },
    {
      id: 'task-os-lab',
      title: '操作系统进程调度实验',
      courseId: 'course-os',
      deadline: dt(nextWeekMonday, 1, '23:59'),
      estimatedMinutes: 150,
      splittable: true,
      priority: 'medium',
      timePreference: 'any',
      notes: '实现时间片轮转与多级反馈队列仿真并对比周转时间',
      status: 'scheduled',
      source: 'manual',
      parentTaskId: null,
      actualMinutes: null,
    },
    {
      id: 'task-math-hw',
      title: '高等数学第八章习题集',
      courseId: 'course-math',
      deadline: dt(currentWeekMonday, 5, '23:59'),
      estimatedMinutes: 90,
      splittable: false,
      priority: 'medium',
      timePreference: 'day',
      notes: '重点完成多元函数偏导数与极值应用题',
      status: 'scheduled',
      source: 'manual',
      parentTaskId: null,
      actualMinutes: null,
    },
    {
      id: 'task-eng-essay',
      title: '大学英语学术写作草稿',
      courseId: 'course-eng',
      deadline: dt(nextWeekMonday, 3, '23:59'),
      estimatedMinutes: 90,
      splittable: false,
      priority: 'low',
      timePreference: 'any',
      notes: '围绕人工智能与教育撰写 500 词议论文初稿',
      status: 'pending',
      source: 'manual',
      parentTaskId: null,
      actualMinutes: null,
    },
  ];

  // Pre-built blocks:
  // - 2 completed blocks in Week 9 (2 x 120m = 240m = 4h invested for 《数据结构》)
  // - 5 confirmed blocks in Week 10 (all strictly non-overlapping with courses, lunch, and each other;
  //   includes 2 blocks on Wed evening so "周三晚上不行" immediately triggers local rescheduling!)
  const blocks: Block[] = [
    {
      id: 'block-ds-done-1',
      taskId: 'task-ds-completed',
      startTime: dt(prevWeekMonday, 0, '19:00'),
      endTime: dt(prevWeekMonday, 0, '21:00'),
      status: 'completed',
      reasonText: '已按计划完成 2 小时《数据结构》专题复习并计入已投入时长。',
      reasonFactors: ['study_plan', 'evening_focus'],
      userMoved: false,
      actualMinutes: 120,
    },
    {
      id: 'block-ds-done-2',
      taskId: 'task-ds-completed',
      startTime: dt(prevWeekMonday, 3, '19:00'),
      endTime: dt(prevWeekMonday, 3, '21:00'),
      status: 'completed',
      reasonText: '分散安排在不同天完成图论复习，累计已投入 4 小时。',
      reasonFactors: ['study_plan', 'spread_days'],
      userMoved: false,
      actualMinutes: 120,
    },
    {
      id: 'block-se-1',
      taskId: 'task-se-spec',
      startTime: dt(currentWeekMonday, 0, '16:00'),
      endTime: dt(currentWeekMonday, 0, '17:30'),
      status: 'confirmed',
      reasonText: '高优先级任务，利用周一双周无课下午整块空档提前推进。',
      reasonFactors: ['high_priority', 'deadline_soon', 'contiguous_slot'],
      userMoved: false,
    },
    {
      id: 'block-os-1',
      taskId: 'task-os-lab',
      startTime: dt(currentWeekMonday, 1, '19:00'),
      endTime: dt(currentWeekMonday, 1, '20:30'),
      status: 'confirmed',
      reasonText: '周二晚间连续空档充足，与白天课程错开并保留课间缓冲。',
      reasonFactors: ['contiguous_slot', 'no_conflict'],
      userMoved: false,
    },
    {
      id: 'block-se-2',
      taskId: 'task-se-spec',
      startTime: dt(currentWeekMonday, 2, '19:00'),
      endTime: dt(currentWeekMonday, 2, '20:30'),
      status: 'confirmed',
      reasonText: '同任务拆块分散至不同天，距截止前留有充足复核余量。',
      reasonFactors: ['high_priority', 'spread_same_task', 'deadline_soon'],
      userMoved: false,
    },
    {
      id: 'block-os-2',
      taskId: 'task-os-lab',
      startTime: dt(currentWeekMonday, 2, '20:45'),
      endTime: dt(currentWeekMonday, 2, '21:45'),
      status: 'confirmed',
      reasonText: '与前一块保留 15 分钟块间休息，完成实验剩余 1 小时部分。',
      reasonFactors: ['respect_break', 'spread_same_task'],
      userMoved: false,
    },
    {
      id: 'block-math-1',
      taskId: 'task-math-hw',
      startTime: dt(currentWeekMonday, 3, '16:00'),
      endTime: dt(currentWeekMonday, 3, '17:30'),
      status: 'confirmed',
      reasonText: '满足“仅白天”时段偏好，紧接周四下午课后 20 分钟整块完成。',
      reasonFactors: ['time_preference_day', 'unsplittable_fit'],
      userMoved: false,
    },
  ];

  return {
    settings,
    constraints,
    courses,
    courseSlots,
    fixedEvents,
    tasks,
    blocks,
    studyProfiles,
    snapshots: [],
    editLogs: [],
    uiPreferences: { ...DEFAULT_UI_PREFERENCES },
  };
}
