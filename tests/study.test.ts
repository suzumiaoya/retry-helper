import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_CONSTRAINTS,
  DEFAULT_LLM_CONFIG,
  DEFAULT_SETTINGS,
  DEFAULT_UI_PREFERENCES,
  STORAGE_KEYS,
  type AppState,
  type Block,
  type Constraints,
  type Course,
  type CourseSlot,
  type FixedEvent,
  type LlmConfig,
  type ParsedTaskDraft,
  type Settings,
  type StudyProfile,
  type Task,
  type TaskSplitSuggestion,
} from '../src/core/types';
import { diffDays, parseLocalDate } from '../src/core/dateUtils';
import {
  applyIncreaseDailyLimit,
  applyReduceTargetHours,
  applyStartEarlier,
  computeCourseGapReport,
  computeCourseWeeklyHours,
  computeInvestedMinutes,
  computeRemainingMinutes,
  getSuggestedTargetMinutes,
} from '../src/core/study/estimator';
import {
  generateStudyTasksForCourse,
} from '../src/core/study/planGenerator';
import {
  PROMPT_VERSION,
  SYSTEM_PROMPTS,
  buildLlmRequestPayload,
  callLlm,
  getOutboundFieldsPreview,
  testLlmConnection,
} from '../src/services/llm';
import {
  clearAllStorage,
  clearLlmApiKey,
  exportStateJson,
  loadAppState,
  loadLlmConfig,
  parseImportedStateJson,
  saveAppState,
  saveLlmConfig,
} from '../src/services/storage';

// ============================================================================
// Helpers & Fixtures
// ============================================================================

const BASE_SETTINGS: Settings = {
  ...DEFAULT_SETTINGS,
  termStartDate: '2026-09-07', // Monday of Week 1
  currentWeek: 5,
  studyTargetCoeff: 0.5,
};

const BASE_COURSE: Course = {
  id: 'course-ds',
  name: '数据结构',
  color: '#3B82F6',
  weeklyHours: 4,
};

const OTHER_COURSE: Course = {
  id: 'course-os',
  name: '操作系统',
  color: '#8B5CF6',
  weeklyHours: 4,
};

function makeCleanConstraints(overrides: Partial<Constraints> = {}): Constraints {
  return {
    ...DEFAULT_CONSTRAINTS,
    dailyStartTime: '08:00',
    dailyEndTime: '22:00',
    unavailableSlots: [],
    maxDailyMinutes: 360,
    minBlockMinutes: 30,
    maxBlockMinutes: 120,
    bufferRatio: 0,
    availabilityRatio: 0.8,
    ...overrides,
  };
}

function createMemoryStorage(options?: { throwQuotaOnSet?: boolean }): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? (store.get(key) ?? null) : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      if (options?.throwQuotaOnSet) {
        const err = new Error('QuotaExceededError: Storage limit reached');
        err.name = 'QuotaExceededError';
        throw err;
      }
      store.set(key, String(value));
    },
  };
}

// ============================================================================
// 1. Macro Study Estimator & AC-07
// ============================================================================

describe('M4 Macro Study Estimator (FR-401..404, FR-407, Q3, AC-07)', () => {
  it('computes weekly hours from course slots (including alternating weeks) and suggested target minutes', () => {
    const slots: CourseSlot[] = [
      {
        id: 's1',
        courseId: BASE_COURSE.id,
        dayOfWeek: 1,
        startPeriod: 1,
        endPeriod: 2, // 2 periods
        weeks: [1, 2, 3, 4, 5, 6, 7, 8],
        teacher: '张老师',
        location: '教一 101',
      },
      {
        id: 's2',
        courseId: BASE_COURSE.id,
        dayOfWeek: 3,
        startPeriod: 3,
        endPeriod: 4, // 2 periods on odd weeks
        weeks: [1, 3, 5, 7],
        teacher: '张老师',
        location: '教一 101',
      },
    ];

    // Total period-weeks = 2*8 + 2*4 = 24 across 8 active weeks -> 3.0 hours/week
    expect(computeCourseWeeklyHours(BASE_COURSE.id, slots)).toBe(3);

    // Suggested target = 3 * 16 * 0.5 * 60 = 1440 min (24h)
    expect(getSuggestedTargetMinutes(BASE_COURSE, slots, BASE_SETTINGS)).toBe(
      1440
    );

    // Fallback 20h (1200 min) when weeklyHours == 0 and no slots
    const emptyCourse: Course = {
      id: 'course-empty',
      name: '选修课',
      color: '#10B981',
      weeklyHours: 0,
    };
    expect(computeCourseWeeklyHours(emptyCourse.id, slots)).toBe(0);
    expect(getSuggestedTargetMinutes(emptyCourse, slots, BASE_SETTINGS)).toBe(
      20 * 60
    );
  });

  it('AC-07: computes invested, remaining (11h), available (6h), gap (5h), and verifies all 3 remediation actions', () => {
    // Target = 30h (1800m), familiarity = 'normal' (0.5), invested = 4h (240m)
    // Remaining = 1800 * (1 - 0.5) - 240 = 660m (11h)
    const profile: StudyProfile = {
      courseId: BASE_COURSE.id,
      examDate: '2026-10-04', // 3 days from now (Oct 1, Oct 2, Oct 3)
      targetMinutes: 30 * 60,
      familiarity: 'normal',
      maxWeeklyBlocks: 4,
      enabled: true,
      weeksBeforeExam: 4,
    };

    const tasks: Task[] = [
      // Completed task with completed block (actualMinutes = 150)
      {
        id: 't-done-block',
        title: '数据结构 · 复习',
        courseId: BASE_COURSE.id,
        deadline: '2026-09-30T23:59:00',
        estimatedMinutes: 120,
        splittable: false,
        priority: 'medium',
        timePreference: 'any',
        notes: '',
        status: 'completed',
        source: 'study',
      },
      // Completed task WITHOUT completed blocks (uses task.actualMinutes ?? estimatedMinutes = 90)
      {
        id: 't-done-noblock',
        title: '数据结构作业一',
        courseId: BASE_COURSE.id,
        deadline: '2026-09-29T23:59:00',
        estimatedMinutes: 90,
        splittable: false,
        priority: 'medium',
        timePreference: 'any',
        notes: '',
        status: 'completed',
        source: 'manual',
      },
      // Uncompleted study block of THIS course (should NOT be subtracted from availableMinutes)
      {
        id: 't-this-study',
        title: '数据结构 · 冲刺',
        courseId: BASE_COURSE.id,
        deadline: '2026-10-03T23:59:00',
        estimatedMinutes: 60,
        splittable: false,
        priority: 'medium',
        timePreference: 'any',
        notes: '',
        status: 'scheduled',
        source: 'study',
      },
      // Non-study task scheduled on Oct 2 (60m -> MUST be subtracted from Oct 2 usable cap)
      {
        id: 't-other-manual',
        title: '计组实验报告',
        courseId: OTHER_COURSE.id,
        deadline: '2026-10-05T23:59:00',
        estimatedMinutes: 60,
        splittable: false,
        priority: 'high',
        timePreference: 'any',
        notes: '',
        status: 'scheduled',
        source: 'manual',
      },
    ];

    const blocks: Block[] = [
      {
        id: 'b-done-1',
        taskId: 't-done-block',
        startTime: '2026-09-28T10:00:00',
        endTime: '2026-09-28T12:00:00',
        status: 'completed',
        reasonText: '',
        reasonFactors: [],
        userMoved: false,
        actualMinutes: 150, // 2.5h actual
      },
      {
        id: 'b-this-study-1',
        taskId: 't-this-study',
        startTime: '2026-10-01T14:00:00',
        endTime: '2026-10-01T15:00:00',
        status: 'confirmed',
        reasonText: '',
        reasonFactors: [],
        userMoved: false,
      },
      {
        id: 'b-other-1',
        taskId: 't-other-manual',
        startTime: '2026-10-02T14:00:00',
        endTime: '2026-10-02T15:00:00',
        status: 'confirmed',
        reasonText: '',
        reasonFactors: [],
        userMoved: false,
      },
    ];

    // Verify invested = 150 + 90 = 240m (4h)
    const invested = computeInvestedMinutes(BASE_COURSE.id, tasks, blocks);
    expect(invested).toBe(240);

    // Verify remaining = 1800 * (1 - 0.5) - 240 = 660m (11h)
    const remaining = computeRemainingMinutes(profile, invested);
    expect(remaining).toBe(660);

    // Construct scenario where raw available = 450m -> 450 * 0.8 = 360m (6h)
    // Days: Oct 1, Oct 2, Oct 3 (3 days), maxDailyMinutes = 170:
    //   Oct 1: min(free 840, cap 170) - 0 (own study block ignored) = 170
    //   Oct 2: min(free 840, cap 170) - 60 (other block) = 110
    //   Oct 3: min(free 840, cap 170) - 0 = 170
    //   Total raw = 170 + 110 + 170 = 450m -> * 0.8 = 360m (6h)
    //   Gap = 660 - 360 = 300m (5h)
    const now = new Date(2026, 9, 1, 8, 0, 0); // 2026-10-01 08:00 local
    const constraints = makeCleanConstraints({
      maxDailyMinutes: 170,
      availabilityRatio: 0.8,
      bufferRatio: 0,
    });

    const report = computeCourseGapReport({
      course: BASE_COURSE,
      profile,
      courses: [BASE_COURSE, OTHER_COURSE],
      courseSlots: [],
      fixedEvents: [],
      tasks,
      blocks,
      settings: BASE_SETTINGS,
      constraints,
      now,
    });

    expect(report.investedMinutes).toBe(240);
    expect(report.remainingMinutes).toBe(660);
    expect(report.availableMinutes).toBe(360);
    expect(report.gapMinutes).toBe(300);
    expect(report.canCover).toBe(false);
    expect(report.scheduledStudyBlocksCount).toBe(1);
    expect(report.daysUntilExam).toBe(3);
    expect(report.isEstimate).toBe(true);

    // --- Remediation 1: Increase daily limit (+60m -> 230m/day) ---
    // Raw = 230 + (230 - 60) + 230 = 630m -> * 0.8 = 504m
    // Gap = 660 - 504 = 156m (shrinks from 300m!)
    const raisedConstraints = applyIncreaseDailyLimit(constraints, 60);
    expect(raisedConstraints.maxDailyMinutes).toBe(230);

    const reportAfterRaise = computeCourseGapReport({
      course: BASE_COURSE,
      profile,
      courses: [BASE_COURSE, OTHER_COURSE],
      courseSlots: [],
      fixedEvents: [],
      tasks,
      blocks,
      settings: BASE_SETTINGS,
      constraints: raisedConstraints,
      now,
    });
    expect(reportAfterRaise.availableMinutes).toBe(504);
    expect(reportAfterRaise.gapMinutes).toBe(156);
    expect(reportAfterRaise.gapMinutes).toBeLessThan(report.gapMinutes);

    // --- Remediation 2: Reduce target hours (-4h -> 26h = 1560m) ---
    // Remaining = 1560 * 0.5 - 240 = 540m (9h)
    // Available stays 360m (6h) -> Gap = 540 - 360 = 180m (3h)
    const reducedProfile = applyReduceTargetHours(profile, 4);
    expect(reducedProfile.targetMinutes).toBe(26 * 60);

    const reportAfterReduce = computeCourseGapReport({
      course: BASE_COURSE,
      profile: reducedProfile,
      courses: [BASE_COURSE, OTHER_COURSE],
      courseSlots: [],
      fixedEvents: [],
      tasks,
      blocks,
      settings: BASE_SETTINGS,
      constraints,
      now,
    });
    expect(reportAfterReduce.remainingMinutes).toBe(540);
    expect(reportAfterReduce.availableMinutes).toBe(360);
    expect(reportAfterReduce.gapMinutes).toBe(180);

    // --- Remediation 3: Start earlier (increase weeksBeforeExam from 1 -> 3 when exam is 21 days away) ---
    // Exam on 2026-10-22 (21 days from Oct 1).
    // With weeksBeforeExam = 1 -> study window is 7 days [Oct 15..Oct 21].
    // With maxDailyMinutes = 60, availabilityRatio = 0.8:
    //   1 week (7 days) -> raw = 420 -> available = round(420 * 0.8) = 336m -> gap = 660 - 336 = 324m.
    // After applyStartEarlier(p, 2) -> weeksBeforeExam = 3 -> study window is 21 days [Oct 1..Oct 21].
    //   3 weeks (21 days) -> raw = 1260 -> available = round(1260 * 0.8) = 1008m -> gap = 0m, canCover = true!
    const farProfile: StudyProfile = {
      ...profile,
      examDate: '2026-10-22',
      weeksBeforeExam: 1,
    };
    const tightConstraints = makeCleanConstraints({
      maxDailyMinutes: 60,
      availabilityRatio: 0.8,
      bufferRatio: 0,
    });

    const reportBeforeEarlier = computeCourseGapReport({
      course: BASE_COURSE,
      profile: farProfile,
      courses: [BASE_COURSE],
      courseSlots: [],
      fixedEvents: [],
      tasks: tasks.filter((t) => t.status === 'completed'),
      blocks: blocks.filter((b) => b.status === 'completed'),
      settings: BASE_SETTINGS,
      constraints: tightConstraints,
      now,
    });
    expect(reportBeforeEarlier.availableMinutes).toBe(336);
    expect(reportBeforeEarlier.gapMinutes).toBe(324);

    const earlierProfile = applyStartEarlier(farProfile, 2);
    expect(earlierProfile.weeksBeforeExam).toBe(3);

    const reportAfterEarlier = computeCourseGapReport({
      course: BASE_COURSE,
      profile: earlierProfile,
      courses: [BASE_COURSE],
      courseSlots: [],
      fixedEvents: [],
      tasks: tasks.filter((t) => t.status === 'completed'),
      blocks: blocks.filter((b) => b.status === 'completed'),
      settings: BASE_SETTINGS,
      constraints: tightConstraints,
      now,
    });
    expect(reportAfterEarlier.availableMinutes).toBe(1008);
    expect(reportAfterEarlier.gapMinutes).toBe(0);
    expect(reportAfterEarlier.canCover).toBe(true);
  });

  it('accounts for course slots, fixed events, unavailable slots, and bufferRatio', () => {
    // Single day before exam: 2026-10-05 (Monday of Week 5), exam on 2026-10-06
    const now = new Date(2026, 9, 5, 8, 0, 0);
    const profile: StudyProfile = {
      courseId: BASE_COURSE.id,
      examDate: '2026-10-06',
      targetMinutes: 600,
      familiarity: 'normal',
      maxWeeklyBlocks: 4,
      enabled: true,
      weeksBeforeExam: 4,
    };
    // Daily window: 08:00-14:00 (360 min)
    // Course slot on Mon Week 5 periods 1-2: 08:00-09:40 (100 min)
    // Fixed event: 10:00-11:00 (60 min)
    // Unavailable slot: 12:00-13:00 (60 min)
    // Free = 360 - 100 - 60 - 60 = 140 min
    // maxDailyMinutes = 200, bufferRatio = 0.25 -> effectiveCap = floor(200 * 0.75) = 150
    // usableCap = min(140, 150) = 140 -> available = round(140 * 0.8) = 112
    const courseSlots: CourseSlot[] = [
      {
        id: 'slot-1',
        courseId: BASE_COURSE.id,
        dayOfWeek: 1,
        startPeriod: 1,
        endPeriod: 2,
        weeks: [5],
        teacher: '王老师',
        location: 'A101',
      },
    ];
    const fixedEvents: FixedEvent[] = [
      {
        id: 'fe-1',
        title: '体检',
        type: 'personal',
        startTime: '2026-10-05T10:00:00',
        endTime: '2026-10-05T11:00:00',
        allDay: false,
        source: 'manual',
      },
    ];
    const constraints = makeCleanConstraints({
      dailyStartTime: '08:00',
      dailyEndTime: '14:00',
      maxDailyMinutes: 200,
      bufferRatio: 0.25,
      availabilityRatio: 0.8,
      unavailableSlots: [
        {
          id: 'u1',
          label: '午休',
          dayOfWeek: null,
          date: null,
          startTime: '12:00',
          endTime: '13:00',
        },
      ],
    });

    const report = computeCourseGapReport({
      course: BASE_COURSE,
      profile,
      courses: [BASE_COURSE],
      courseSlots,
      fixedEvents,
      tasks: [],
      blocks: [],
      settings: BASE_SETTINGS,
      constraints,
      now,
    });

    expect(report.availableMinutes).toBe(112);
    expect(report.remainingMinutes).toBe(300);
    expect(report.gapMinutes).toBe(188);
  });
});

// ============================================================================
// 2. Study Plan Generator (FR-405 & Q10)
// ============================================================================

describe('M4 Study Plan Generator (FR-405 & Q10)', () => {
  it('generates progressive weekly ramp with sprint ONLY within 7 days of exam', () => {
    // 28 days before exam: 2026-10-01 -> exam 2026-10-29
    const now = new Date(2026, 9, 1, 9, 0, 0);
    const examDate = '2026-10-29';
    const examDay = parseLocalDate(examDate);

    const profile: StudyProfile = {
      courseId: BASE_COURSE.id,
      examDate,
      targetMinutes: 1200,
      familiarity: 'normal',
      maxWeeklyBlocks: 4,
      enabled: true,
      weeksBeforeExam: 4,
    };

    // Remaining = 600 min = 10 blocks of 60 min -> exact ramp [1, 2, 3, 4]
    const result = generateStudyTasksForCourse({
      course: BASE_COURSE,
      profile,
      remainingMinutes: 600,
      existingTasks: [],
      constraints: makeCleanConstraints(),
      settings: BASE_SETTINGS,
      now,
    });

    expect(result.taskIdsToReplace).toEqual([]);
    expect(result.tasksToCreate).toHaveLength(10);

    // Group by deadline to verify progressive counts [1, 2, 3, 4]
    const byDeadline = new Map<string, Task[]>();
    for (const task of result.tasksToCreate) {
      expect(task.source).toBe('study');
      expect(task.splittable).toBe(false);
      expect(task.priority).toBe('medium');
      expect(task.estimatedMinutes).toBe(60);
      expect(task.notes).toBe('');
      expect(task.courseId).toBe(BASE_COURSE.id);
      expect(task.deadline).toBeTruthy();

      const deadlineDay = parseLocalDate(task.deadline!);
      const daysBeforeExam = diffDays(deadlineDay, examDay);
      expect(daysBeforeExam).toBeGreaterThanOrEqual(1);

      // FR-405 ④: sprint ONLY within 7 days before examDate
      if (task.studyBlockType === 'sprint') {
        expect(daysBeforeExam).toBeLessThanOrEqual(7);
        expect(task.title).toBe('数据结构 · 冲刺');
      } else {
        expect(daysBeforeExam).toBeGreaterThan(7);
        expect(['数据结构 · 预习', '数据结构 · 复习']).toContain(task.title);
      }

      const list = byDeadline.get(task.deadline!) ?? [];
      list.push(task);
      byDeadline.set(task.deadline!, list);
    }

    const sortedDeadlines = Array.from(byDeadline.keys()).sort();
    expect(sortedDeadlines).toHaveLength(4);
    const counts = sortedDeadlines.map((d) => byDeadline.get(d)!.length);
    expect(counts).toEqual([1, 2, 3, 4]);

    // Only the final week (closest to exam) has sprint blocks
    const finalWeekTasks = byDeadline.get(sortedDeadlines[3])!;
    expect(finalWeekTasks.every((t) => t.studyBlockType === 'sprint')).toBe(
      true
    );
    for (let i = 0; i < 3; i++) {
      const earlierTasks = byDeadline.get(sortedDeadlines[i])!;
      expect(earlierTasks.every((t) => t.studyBlockType !== 'sprint')).toBe(
        true
      );
    }
  });

  it('replaces uncompleted study tasks on repeated generation without duplicates while keeping completed & non-study tasks', () => {
    const now = new Date(2026, 9, 1, 9, 0, 0);
    const profile: StudyProfile = {
      courseId: BASE_COURSE.id,
      examDate: '2026-10-29',
      targetMinutes: 1200,
      familiarity: 'normal',
      maxWeeklyBlocks: 4,
      enabled: true,
      weeksBeforeExam: 4,
    };

    const existingTasks: Task[] = [
      {
        id: 'old-study-pending',
        title: '数据结构 · 复习',
        courseId: BASE_COURSE.id,
        deadline: '2026-10-15T23:59:00',
        estimatedMinutes: 60,
        splittable: false,
        priority: 'medium',
        timePreference: 'any',
        notes: '',
        status: 'pending',
        source: 'study',
      },
      {
        id: 'old-study-scheduled',
        title: '数据结构 · 冲刺',
        courseId: BASE_COURSE.id,
        deadline: '2026-10-28T23:59:00',
        estimatedMinutes: 60,
        splittable: false,
        priority: 'medium',
        timePreference: 'any',
        notes: '',
        status: 'scheduled',
        source: 'study',
      },
      {
        id: 'old-study-completed',
        title: '数据结构 · 预习',
        courseId: BASE_COURSE.id,
        deadline: '2026-10-08T23:59:00',
        estimatedMinutes: 60,
        splittable: false,
        priority: 'medium',
        timePreference: 'any',
        notes: '',
        status: 'completed',
        source: 'study',
      },
      {
        id: 'manual-task-same-course',
        title: '数据结构实验三',
        courseId: BASE_COURSE.id,
        deadline: '2026-10-12T23:59:00',
        estimatedMinutes: 120,
        splittable: true,
        priority: 'high',
        timePreference: 'any',
        notes: '',
        status: 'pending',
        source: 'manual',
      },
      {
        id: 'other-course-study',
        title: '操作系统 · 复习',
        courseId: OTHER_COURSE.id,
        deadline: '2026-10-20T23:59:00',
        estimatedMinutes: 60,
        splittable: false,
        priority: 'medium',
        timePreference: 'any',
        notes: '',
        status: 'pending',
        source: 'study',
      },
    ];

    // Remaining = 300 min (5 blocks) -> trims furthest weeks from [1,2,3,4] -> total 300 min
    const firstGen = generateStudyTasksForCourse({
      course: BASE_COURSE,
      profile,
      remainingMinutes: 300,
      existingTasks,
      constraints: makeCleanConstraints(),
      settings: BASE_SETTINGS,
      now,
    });

    expect(firstGen.taskIdsToReplace.sort()).toEqual([
      'old-study-pending',
      'old-study-scheduled',
    ]);
    expect(
      firstGen.tasksToCreate.reduce((s, t) => s + t.estimatedMinutes, 0)
    ).toBe(300);

    // Apply replacement, then generate a second time -> should replace firstGen's tasks cleanly
    const updatedTasks = [
      ...existingTasks.filter((t) => !firstGen.taskIdsToReplace.includes(t.id)),
      ...firstGen.tasksToCreate,
    ];

    const secondGen = generateStudyTasksForCourse({
      course: BASE_COURSE,
      profile,
      remainingMinutes: 300,
      existingTasks: updatedTasks,
      constraints: makeCleanConstraints(),
      settings: BASE_SETTINGS,
      now: new Date(2026, 9, 1, 9, 5, 0),
    });

    expect(secondGen.taskIdsToReplace.sort()).toEqual(
      firstGen.tasksToCreate.map((t) => t.id).sort()
    );
    const finalTasks = [
      ...updatedTasks.filter((t) => !secondGen.taskIdsToReplace.includes(t.id)),
      ...secondGen.tasksToCreate,
    ];
    const uncompletedDsStudy = finalTasks.filter(
      (t) =>
        t.courseId === BASE_COURSE.id &&
        t.source === 'study' &&
        t.status !== 'completed'
    );
    expect(uncompletedDsStudy).toHaveLength(5);
  });

  it('generates 1 review block/week (60 min) for next 4 weeks when examDate is null', () => {
    const now = new Date(2026, 9, 1, 9, 0, 0);
    const profile: StudyProfile = {
      courseId: BASE_COURSE.id,
      examDate: null,
      targetMinutes: 1200,
      familiarity: 'normal',
      maxWeeklyBlocks: 4,
      enabled: true,
      weeksBeforeExam: 4,
    };

    const result = generateStudyTasksForCourse({
      course: BASE_COURSE,
      profile,
      remainingMinutes: 600,
      existingTasks: [],
      constraints: makeCleanConstraints(),
      settings: BASE_SETTINGS,
      now,
    });

    expect(result.tasksToCreate).toHaveLength(4);
    for (const task of result.tasksToCreate) {
      expect(task.studyBlockType).toBe('review');
      expect(task.title).toBe('数据结构 · 复习');
      expect(task.estimatedMinutes).toBe(60);
      expect(task.source).toBe('study');
      expect(task.splittable).toBe(false);
    }
  });
});

// ============================================================================
// 3. LLM Service Privacy (AC-11), Replay Mode (AC-10), Validation & Degradation
// ============================================================================

describe('LLM Service (FR-313, FR-314, FR-606, AC-10, AC-11)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('AC-11: buildLlmRequestPayload never leaks studentId/studentName/apiKey and excludes teacherName by default', () => {
    expect(PROMPT_VERSION).toBe('v1.0');
    expect(SYSTEM_PROMPTS.parse_task).toContain(PROMPT_VERSION);

    const secretKey = 'sk-super-secret-api-key-999999';
    const defaultConfig: LlmConfig = {
      ...DEFAULT_LLM_CONFIG,
      apiKey: secretKey,
      sendTeacherName: false,
    };

    const courseSlots: CourseSlot[] = [
      {
        id: 'slot-1',
        courseId: BASE_COURSE.id,
        dayOfWeek: 4,
        startPeriod: 5,
        endPeriod: 6,
        weeks: [1, 2, 3, 4, 5],
        teacher: '林教授秘密姓名',
        location: '东教 302',
      },
    ];

    const payloadDefault = buildLlmRequestPayload(
      'parse_adjustment',
      '周四下午没课了',
      {
        courses: [BASE_COURSE],
        courseSlots,
        settings: BASE_SETTINGS,
        now: new Date(2026, 9, 1, 10, 0, 0),
      },
      defaultConfig
    );

    const serializedDefault = JSON.stringify(payloadDefault);
    expect(serializedDefault).not.toContain(secretKey);
    expect(serializedDefault).not.toContain('studentId');
    expect(serializedDefault).not.toContain('studentName');
    expect(serializedDefault).not.toContain('identityNumber');
    expect(serializedDefault).not.toContain('林教授秘密姓名');
    expect(serializedDefault).not.toContain('teacherName');

    // Outbound fields preview matches default payload
    const previewDefault = getOutboundFieldsPreview(defaultConfig);
    const previewMap = new Map(previewDefault.map((p) => [p.field, p.included]));
    expect(previewMap.get('teacherName')).toBe(false);
    expect(previewMap.get('studentId')).toBe(false);
    expect(previewMap.get('studentName')).toBe(false);
    expect(previewMap.get('identityNumber')).toBe(false);
    expect(previewMap.get('apiKey')).toBe(false);
    expect(previewMap.get('userInput')).toBe(true);
    expect(previewMap.get('courses')).toBe(true);

    // When sendTeacherName is enabled, both preview and payload include teacherName
    const withTeacherConfig: LlmConfig = {
      ...defaultConfig,
      sendTeacherName: true,
    };
    const previewWithTeacher = getOutboundFieldsPreview(withTeacherConfig);
    expect(
      previewWithTeacher.find((p) => p.field === 'teacherName')?.included
    ).toBe(true);

    const payloadWithTeacher = buildLlmRequestPayload(
      'parse_adjustment',
      '周四下午没课了',
      {
        courses: [BASE_COURSE],
        courseSlots,
        settings: BASE_SETTINGS,
        now: new Date(2026, 9, 1, 10, 0, 0),
      },
      withTeacherConfig
    );
    const serializedWithTeacher = JSON.stringify(payloadWithTeacher);
    expect(serializedWithTeacher).toContain('林教授秘密姓名');
    expect(serializedWithTeacher).not.toContain(secretKey);
  });

  it('AC-10: replayMode makes ZERO fetch calls and validates replay responses', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const replayConfig: LlmConfig = {
      ...DEFAULT_LLM_CONFIG,
      replayMode: true,
      apiKey: '',
    };

    const mockDraft: ParsedTaskDraft = {
      title: '计组实验二报告',
      courseId: null,
      courseNameHint: '计算机组成原理',
      deadline: '2026-10-09T23:59:00',
      estimatedMinutes: 240,
      splittable: true,
      priority: 'high',
      timePreference: 'any',
      notes: '',
    };

    const res = await callLlm<ParsedTaskDraft>({
      feature: 'parse_task',
      userInput: '计组实验二报告，下周五前写完，大约 4 小时',
      config: replayConfig,
      replayResolver: () => ({
        ok: true,
        data: mockDraft,
        fromReplay: true,
        latencyMs: 0,
      }),
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.fromReplay).toBe(true);
      expect(res.data.title).toBe('计组实验二报告');
      expect(res.data.estimatedMinutes).toBe(240);
    }

    const ping = await testLlmConnection(replayConfig);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(ping.ok).toBe(true);
  });

  it('validates split_task sub-block sum, retries once on schema error, and degrades cleanly on failure', async () => {
    const liveConfig: LlmConfig = {
      ...DEFAULT_LLM_CONFIG,
      apiKey: 'sk-test-123',
      replayMode: false,
      timeoutMs: 5000,
    };

    // Attempt 1 returns invalid sum (60+60 != 240); Attempt 2 returns valid fenced JSON (120+120 == 240)
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    originalTitle: '计组实验二报告',
                    totalMinutes: 240,
                    subtasks: [
                      { title: '第一部分', estimatedMinutes: 60 },
                      { title: '第二部分', estimatedMinutes: 60 },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content:
                    '```json\n' +
                    JSON.stringify({
                      originalTitle: '计组实验二报告',
                      totalMinutes: 240,
                      subtasks: [
                        { title: '实验数据整理与截图', estimatedMinutes: 120 },
                        { title: '撰写报告与结论', estimatedMinutes: 120 },
                      ],
                    }) +
                    '\n```',
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );

    const splitRes = await callLlm<TaskSplitSuggestion>({
      feature: 'split_task',
      userInput: '计组实验二报告 240分钟',
      config: liveConfig,
    });

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(splitRes.ok).toBe(true);
    if (splitRes.ok) {
      expect(splitRes.fromReplay).toBe(false);
      expect(splitRes.data.subtasks).toHaveLength(2);
      expect(
        splitRes.data.subtasks.reduce((s, item) => s + item.estimatedMinutes, 0)
      ).toBe(240);
    }

    // Network failure degrades cleanly with reason + step (FR-314)
    fetchSpy.mockRejectedValueOnce(new Error('Failed to fetch'));
    const failRes = await callLlm<ParsedTaskDraft>({
      feature: 'parse_task',
      userInput: '写实验报告',
      config: liveConfig,
    });
    expect(failRes.ok).toBe(false);
    if (!failRes.ok) {
      expect(failRes.reason).toBe('network');
      expect(failRes.step).toBe('network_request');
      expect(failRes.message.length).toBeGreaterThan(0);
    }
  });
});

// ============================================================================
// 4. Storage Service (FR-601, FR-602, FR-604, FR-605, NFR-6, AC-11)
// ============================================================================

describe('Storage Service (FR-601..605, NFR-6, AC-11)', () => {
  let memoryStorage: Storage;

  beforeEach(() => {
    memoryStorage = createMemoryStorage();
    vi.stubGlobal('localStorage', memoryStorage);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('saves, loads, exports, imports AppState, handles corrupt JSON, QuotaExceededError, clearLlmApiKey, and clearAllStorage', async () => {
    const sampleState: AppState = {
      settings: BASE_SETTINGS,
      constraints: makeCleanConstraints(),
      courses: [BASE_COURSE],
      courseSlots: [],
      fixedEvents: [],
      tasks: [],
      blocks: [],
      studyProfiles: {},
      snapshots: [],
      editLogs: [],
      uiPreferences: DEFAULT_UI_PREFERENCES,
    };

    expect(await loadAppState()).toEqual({ status: 'empty' });

    const saveRes = await saveAppState(sampleState);
    expect(saveRes).toEqual({ ok: true });

    const loaded = await loadAppState();
    expect(loaded.status).toBe('ok');
    if (loaded.status === 'ok') {
      expect(loaded.state.courses[0].name).toBe('数据结构');
    }

    // Export / Import roundtrip
    const exported = exportStateJson(sampleState);
    const imported = parseImportedStateJson(exported);
    expect(imported.ok).toBe(true);
    if (imported.ok) {
      expect(imported.state.courses).toHaveLength(1);
    }
    expect(parseImportedStateJson('{invalid').ok).toBe(false);

    // Corrupt JSON preservation under STORAGE_KEYS.CORRUPT (FR-601, Section 9.3)
    const corruptRaw = '{"settings": broken_json';
    memoryStorage.setItem(STORAGE_KEYS.STATE, corruptRaw);
    const corruptResult = await loadAppState();
    expect(corruptResult.status).toBe('corrupt');
    if (corruptResult.status === 'corrupt') {
      expect(corruptResult.raw).toBe(corruptRaw);
    }
    expect(memoryStorage.getItem(STORAGE_KEYS.CORRUPT)).toBe(corruptRaw);

    // AC-11: clearLlmApiKey removes key from localStorage
    const apiKey = 'sk-must-be-cleared-12345';
    await saveLlmConfig({ ...DEFAULT_LLM_CONFIG, apiKey });
    expect(memoryStorage.getItem(STORAGE_KEYS.LLM)).toContain(apiKey);

    await clearLlmApiKey();
    expect(memoryStorage.getItem(STORAGE_KEYS.LLM)).not.toContain(apiKey);
    expect((await loadLlmConfig()).apiKey).toBe('');

    // AC-11: clearAllStorage removes all app keys without touching unrelated keys
    memoryStorage.setItem('unrelated-app-key', 'keep-me');
    await clearAllStorage();
    expect(memoryStorage.getItem(STORAGE_KEYS.STATE)).toBeNull();
    expect(memoryStorage.getItem(STORAGE_KEYS.LLM)).toBeNull();
    expect(memoryStorage.getItem(STORAGE_KEYS.CORRUPT)).toBeNull();
    expect(memoryStorage.getItem('unrelated-app-key')).toBe('keep-me');

    // NFR-6: QuotaExceededError handling
    const fullStorage = createMemoryStorage({ throwQuotaOnSet: true });
    vi.stubGlobal('localStorage', fullStorage);
    const quotaRes = await saveAppState(sampleState);
    expect(quotaRes.ok).toBe(false);
    if (!quotaRes.ok) {
      expect(quotaRes.quotaExceeded).toBe(true);
      expect(quotaRes.message).toContain('QuotaExceededError');
    }
  });
});
