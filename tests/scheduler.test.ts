import { describe, expect, it } from 'vitest';
import {
  addDays,
  combineDateAndTime,
  formatLocalDate,
  formatLocalDateTime,
  getDayOfWeek,
  minutesBetween,
  overlaps,
  parseLocalDate,
  parseLocalDateTime,
} from '../src/core/dateUtils';
import {
  DEFAULT_CONSTRAINTS,
  DEFAULT_SETTINGS,
  type Block,
  type Constraints,
  type Course,
  type CourseSlot,
  type DayOfWeek,
  type FixedEvent,
  type Settings,
  type StudyProfile,
  type Task,
  type TaskPriority,
  type TimePreference,
  type UnavailableSlot,
} from '../src/core/types';
import { generateBlockReason } from '../src/core/scheduler/reasons';
import {
  findConflictingBlockIds,
  findLockedConflictingBlockIds,
  fullWeekReschedule,
  localReschedule,
} from '../src/core/scheduler/reschedule';
import { solveSchedule } from '../src/core/scheduler/solver';
import {
  expandCourseSlotsToIntervals,
  expandUnavailableToIntervals,
  getEffectiveMaxDailyMinutes,
  validateSchedule,
  validateSingleBlockMove,
} from '../src/core/scheduler/validator';

// ============================================================================
// Deterministic PRNG (Mulberry32) for reproducible 100-scenario fuzz testing
// ============================================================================

function createRng(seed: number) {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (min: number, max: number): number =>
    Math.floor(next() * (max - min + 1)) + min;
  const pick = <T>(arr: readonly T[]): T => arr[Math.floor(next() * arr.length)];
  const chance = (p: number): boolean => next() < p;
  return { next, int, pick, chance };
}

function makeBaseSettings(termStartDate = '2026-09-07'): Settings {
  return {
    ...DEFAULT_SETTINGS,
    termStartDate,
    currentWeek: 1,
    periods: DEFAULT_SETTINGS.periods.map((p) => ({ ...p })),
  };
}

function makeBaseConstraints(overrides: Partial<Constraints> = {}): Constraints {
  return {
    ...DEFAULT_CONSTRAINTS,
    unavailableSlots: DEFAULT_CONSTRAINTS.unavailableSlots.map((u) => ({ ...u })),
    ...overrides,
  };
}

function makeTask(overrides: Partial<Task> & { id: string; title: string }): Task {
  return {
    courseId: null,
    deadline: null,
    estimatedMinutes: 60,
    splittable: true,
    priority: 'medium',
    timePreference: 'any',
    notes: '',
    status: 'pending',
    source: 'manual',
    parentTaskId: null,
    isContainer: false,
    actualMinutes: null,
    studyBlockType: null,
    targetWeek: null,
    ...overrides,
  };
}

// ============================================================================
// 1. Validator & Interval Expansion Unit Tests
// ============================================================================

describe('Validator helpers & rule reason generator', () => {
  it('computes effective max daily minutes with bufferRatio (Q8)', () => {
    expect(getEffectiveMaxDailyMinutes(makeBaseConstraints({ maxDailyMinutes: 360, bufferRatio: 0 }))).toBe(360);
    expect(getEffectiveMaxDailyMinutes(makeBaseConstraints({ maxDailyMinutes: 360, bufferRatio: 0.2 }))).toBe(288);
    expect(getEffectiveMaxDailyMinutes(makeBaseConstraints({ maxDailyMinutes: 300, bufferRatio: 0.15 }))).toBe(255);
    expect(getEffectiveMaxDailyMinutes(makeBaseConstraints({ maxDailyMinutes: 200, bufferRatio: 0.29 }))).toBe(142);
    expect(getEffectiveMaxDailyMinutes(makeBaseConstraints({ maxDailyMinutes: 360, bufferRatio: 1 }))).toBe(0);
  });

  it('expands CourseSlots and UnavailableSlots accurately across date range', () => {
    const settings = makeBaseSettings('2026-09-07'); // Week 1 Monday
    const courses: Course[] = [
      { id: 'c1', name: '数据结构', color: '#3B82F6', weeklyHours: 2 },
    ];
    const courseSlots: CourseSlot[] = [
      {
        id: 'cs1',
        courseId: 'c1',
        dayOfWeek: 1, // Monday
        startPeriod: 1,
        endPeriod: 2,
        weeks: [1, 3], // Odd weeks only
        teacher: '张老师',
        location: 'A101',
      },
    ];

    const expanded = expandCourseSlotsToIntervals(
      courseSlots,
      courses,
      settings,
      parseLocalDate('2026-09-07'),
      parseLocalDate('2026-09-27') // Weeks 1..3
    );
    expect(expanded).toHaveLength(2);
    expect(formatLocalDateTime(expanded[0].start)).toBe('2026-09-07T08:00:00');
    expect(formatLocalDateTime(expanded[0].end)).toBe('2026-09-07T09:40:00');
    expect(formatLocalDateTime(expanded[1].start)).toBe('2026-09-21T08:00:00');
    expect(formatLocalDateTime(expanded[1].end)).toBe('2026-09-21T09:40:00');

    const unavails: UnavailableSlot[] = [
      { id: 'u1', label: '午休', dayOfWeek: null, date: null, startTime: '12:00', endTime: '13:30' },
      { id: 'u2', label: '周三晚', dayOfWeek: 3, date: null, startTime: '18:00', endTime: '22:00' },
      { id: 'u3', label: '临时外出', dayOfWeek: null, date: '2026-09-10', startTime: '15:00', endTime: '17:00' },
    ];
    const expandedUnavail = expandUnavailableToIntervals(
      unavails,
      parseLocalDate('2026-09-07'),
      parseLocalDate('2026-09-13')
    );
    // 7 daily lunches + 1 Wed evening + 1 Thu one-off = 9
    expect(expandedUnavail).toHaveLength(9);
  });

  it('generates deterministic Chinese reason text and factor tags without LLM (FR-308)', () => {
    const now = parseLocalDateTime('2026-09-07T08:00:00');
    const task = makeTask({
      id: 't1',
      title: '计组实验二报告',
      courseId: 'c1',
      deadline: '2026-09-10T23:59:00',
      priority: 'high',
      source: 'study',
    });
    const course: Course = { id: 'c1', name: '计算机组成原理', color: '#3B82F6', weeklyHours: 4 };
    const reason = generateBlockReason({
      task,
      blockStart: parseLocalDateTime('2026-09-08T10:00:00'),
      blockEnd: parseLocalDateTime('2026-09-08T11:30:00'),
      course,
      effectivePriority: 'high',
      examBoosted: true,
      scoreBreakdown: {
        earlyPlacement: 32,
        taskSpread: 35,
        courseSpread: 20,
        fragmentation: 6,
      },
      now,
    });
    expect(reason.reasonText).toContain('距截止 3 天');
    expect(reason.reasonText).toContain('计算机组成原理');
    expect(reason.reasonText).toContain('周二上午');
    expect(reason.reasonFactors).toContain('exam_boost');
    expect(reason.reasonFactors).toContain('priority_high');
    expect(reason.reasonFactors).toContain('spread_task_days');
    expect(reason.reasonFactors).toContain('low_fragmentation');
  });
});

// ============================================================================
// 2. AC-03: 100 Randomized Scenarios -> ZERO Hard Constraint Violations
// ============================================================================

describe('AC-03: 100 randomized scenarios zero hard-constraint violations', () => {
  it('passes 100 seeded randomized scenarios with 0 violations and fast runtime', () => {
    const startTimeTotal = performance.now();
    let maxRunMs = 0;
    let totalBlocksScheduled = 0;
    let totalInfeasible = 0;

    for (let seed = 1; seed <= 100; seed++) {
      const rng = createRng(seed * 7919 + 13);
      const settings = makeBaseSettings('2026-09-07');
      const nowDayOffset = rng.int(0, 6);
      const nowHour = rng.int(7, 15);
      const nowMinute = rng.pick([0, 7, 15, 23, 30, 45]);
      const now = addDays(parseLocalDate('2026-09-07'), nowDayOffset);
      now.setHours(nowHour, nowMinute, rng.pick([0, 17, 42]), 0);

      // Random constraints
      const dailyStartHour = rng.pick([7, 8, 9]);
      const dailyEndHour = rng.pick([21, 22, 23]);
      const minBlockMinutes = rng.pick([30, 45, 60]);
      const maxBlockMinutes = rng.pick([90, 120, 150, 180].filter((v) => v >= minBlockMinutes));
      const maxDailyMinutes = rng.pick([180, 240, 300, 360, 420]);
      const breakMinutes = rng.pick([0, 10, 15, 30]);
      const bufferRatio = rng.pick([0, 0, 0.1, 0.15, 0.2, 0.25]);
      const slotGranularityMinutes = rng.pick([15, 15, 30]);
      const dayNightBoundary = rng.pick(['17:00', '18:00', '19:00']);
      const enableExamBoost = rng.chance(0.7);

      const unavailableSlots: UnavailableSlot[] = [
        {
          id: 'lunch',
          label: '午休',
          dayOfWeek: null,
          date: null,
          startTime: '12:00',
          endTime: '13:30',
        },
      ];
      const extraUnavailCount = rng.int(0, 4);
      for (let u = 0; u < extraUnavailCount; u++) {
        const sH = rng.int(8, 20);
        const durH = rng.int(1, 2);
        const eH = Math.min(23, sH + durH);
        if (rng.chance(0.5)) {
          unavailableSlots.push({
            id: `u-dow-${u}`,
            label: `固定不可用${u}`,
            dayOfWeek: rng.int(1, 7) as DayOfWeek,
            date: null,
            startTime: `${String(sH).padStart(2, '0')}:00`,
            endTime: `${String(eH).padStart(2, '0')}:00`,
          });
        } else {
          const uDate = formatLocalDate(addDays(now, rng.int(0, 14)));
          unavailableSlots.push({
            id: `u-date-${u}`,
            label: `临时不可用${u}`,
            dayOfWeek: null,
            date: uDate,
            startTime: `${String(sH).padStart(2, '0')}:00`,
            endTime: `${String(eH).padStart(2, '0')}:00`,
          });
        }
      }

      const constraints: Constraints = {
        dailyStartTime: `${String(dailyStartHour).padStart(2, '0')}:00`,
        dailyEndTime: `${String(dailyEndHour).padStart(2, '0')}:00`,
        unavailableSlots,
        maxDailyMinutes,
        minBlockMinutes,
        maxBlockMinutes,
        breakMinutes,
        bufferRatio,
        slotGranularityMinutes,
        enableExamBoost,
        availabilityRatio: 0.8,
        dayNightBoundary,
      };

      // Random courses & courseSlots
      const courseCount = rng.int(3, 7);
      const courses: Course[] = [];
      const courseSlots: CourseSlot[] = [];
      const studyProfiles: Record<string, StudyProfile> = {};

      for (let c = 0; c < courseCount; c++) {
        const courseId = `course-${c}`;
        courses.push({
          id: courseId,
          name: `课程${c + 1}`,
          color: '#3B82F6',
          weeklyHours: rng.int(2, 4),
        });
        const slotCount = rng.int(1, 3);
        for (let s = 0; s < slotCount; s++) {
          const sp = rng.pick([1, 3, 5, 7, 9]);
          const ep = Math.min(12, sp + rng.pick([1, 2]));
          const weekMode = rng.pick(['all', 'odd', 'even']);
          const weeks: number[] = [];
          for (let w = 1; w <= 16; w++) {
            if (weekMode === 'all' || (weekMode === 'odd' && w % 2 === 1) || (weekMode === 'even' && w % 2 === 0)) {
              weeks.push(w);
            }
          }
          courseSlots.push({
            id: `cs-${c}-${s}`,
            courseId,
            dayOfWeek: rng.int(1, 5) as DayOfWeek,
            startPeriod: sp,
            endPeriod: ep,
            weeks,
            teacher: '教师',
            location: '教学楼',
          });
        }

        if (rng.chance(0.4)) {
          studyProfiles[courseId] = {
            courseId,
            examDate: formatLocalDate(addDays(now, rng.int(2, 18))),
            targetMinutes: 1200,
            familiarity: 'normal',
            maxWeeklyBlocks: 4,
            enabled: true,
            weeksBeforeExam: 4,
          };
        }
      }

      // Random fixed events (including occasional allDay events)
      const fixedEvents: FixedEvent[] = [];
      const feCount = rng.int(0, 6);
      for (let f = 0; f < feCount; f++) {
        const feDay = addDays(now, rng.int(0, 14));
        const allDay = rng.chance(0.2);
        if (allDay) {
          fixedEvents.push({
            id: `fe-${f}`,
            title: `全天事件${f}`,
            type: 'personal',
            startTime: formatLocalDateTime(combineDateAndTime(feDay, '00:00')),
            endTime: formatLocalDateTime(combineDateAndTime(feDay, '23:59')),
            allDay: true,
            source: 'manual',
          });
        } else {
          const sH = rng.int(8, 19);
          const eH = Math.min(22, sH + rng.int(1, 3));
          fixedEvents.push({
            id: `fe-${f}`,
            title: `固定事件${f}`,
            type: rng.pick(['exam', 'makeup', 'personal']),
            startTime: formatLocalDateTime(combineDateAndTime(feDay, `${String(sH).padStart(2, '0')}:00`)),
            endTime: formatLocalDateTime(combineDateAndTime(feDay, `${String(eH).padStart(2, '0')}:00`)),
            allDay: false,
            source: 'manual',
          });
        }
      }

      // Random tasks (diverse mix of splittable/non-splittable, deadlines, preferences, study, containers)
      const taskCount = rng.int(5, 18);
      const tasks: Task[] = [];
      for (let t = 0; t < taskCount; t++) {
        const hasDeadline = rng.chance(0.75);
        const dlDay = addDays(now, rng.int(1, 16));
        const dlTime = rng.pick(['12:00', '18:00', '22:00', '23:59']);
        const splittable = rng.chance(0.7);
        const estMin = rng.pick([20, 30, 45, 60, 75, 90, 100, 120, 150, 180, 240]);
        const isContainer = rng.chance(0.08);
        const status = rng.chance(0.08)
          ? rng.pick(['completed', 'abandoned'] as const)
          : 'pending';
        const source = rng.pick(['manual', 'ai_split', 'study'] as const);
        const courseId = source === 'study' || rng.chance(0.5) ? rng.pick(courses).id : null;

        tasks.push(
          makeTask({
            id: `task-${seed}-${t}`,
            title: `任务${t + 1}`,
            courseId,
            deadline: hasDeadline
              ? formatLocalDateTime(combineDateAndTime(dlDay, dlTime))
              : null,
            estimatedMinutes: estMin,
            splittable,
            priority: rng.pick(['high', 'medium', 'low'] as TaskPriority[]),
            timePreference: rng.pick(['any', 'any', 'any', 'day', 'night'] as TimePreference[]),
            status,
            source,
            isContainer,
          })
        );
      }

      // Optionally pre-lock 1-2 valid blocks from an initial mini-solve of the first 2 tasks
      let existingBlocks: Block[] = [];
      if (rng.chance(0.5) && tasks.length >= 2) {
        const preSolve = solveSchedule({
          tasks: tasks.slice(0, 2),
          existingBlocks: [],
          courses,
          courseSlots,
          fixedEvents,
          studyProfiles,
          settings,
          constraints,
          now,
        });
        existingBlocks = preSolve.blocks.map((b) => ({
          ...b,
          status: 'locked' as const,
        }));
      }

      const t0 = performance.now();
      const result = solveSchedule({
        tasks,
        existingBlocks,
        courses,
        courseSlots,
        fixedEvents,
        studyProfiles,
        settings,
        constraints,
        now,
      });
      const elapsed = performance.now() - t0;
      if (elapsed > maxRunMs) maxRunMs = elapsed;

      // NFR-1: every run well under 1000ms
      expect(elapsed).toBeLessThan(1000);

      // AC-03: Zero hard constraint violations!
      expect(result.validation.violations, `Seed ${seed} internal validation failed`).toEqual([]);
      expect(result.validation.valid, `Seed ${seed} invalid`).toBe(true);

      // Independent validator double-check
      const independentCheck = validateSchedule({
        blocks: result.blocks,
        tasks,
        courses,
        courseSlots,
        fixedEvents,
        settings,
        constraints,
        now,
        checkPastForDraftsOnly: true,
      });
      expect(independentCheck.violations, `Seed ${seed} independent check failed`).toEqual([]);
      expect(independentCheck.valid).toBe(true);

      // Check every newly placed block has rule-based explanation (FR-308, NFR-5)
      for (const blk of result.blocks) {
        if (blk.status === 'draft') {
          expect(blk.reasonText.length).toBeGreaterThan(0);
          expect(blk.reasonFactors.length).toBeGreaterThan(0);
        }
      }

      // Verify determinism on first 10 seeds
      if (seed <= 10) {
        const rerun = solveSchedule({
          tasks,
          existingBlocks,
          courses,
          courseSlots,
          fixedEvents,
          studyProfiles,
          settings,
          constraints,
          now,
        });
        expect(rerun.blocks).toEqual(result.blocks);
        expect(rerun.infeasible).toEqual(result.infeasible);
      }

      totalBlocksScheduled += result.blocks.length;
      totalInfeasible += result.infeasible.length;
    }

    const totalMs = performance.now() - startTimeTotal;
    console.log(
      `[AC-03] 100 random scenarios: 0 violations | total=${totalMs.toFixed(1)}ms | avg=${(totalMs / 100).toFixed(2)}ms | max=${maxRunMs.toFixed(2)}ms | blocks=${totalBlocksScheduled} | infeasible=${totalInfeasible}`
    );
    expect(totalBlocksScheduled).toBeGreaterThan(100);
  });
});

// ============================================================================
// 3. AC-04: Infeasible Report (3h free before DDL vs 5h task)
// ============================================================================

describe('AC-04: Infeasible task detection and actionable report', () => {
  it('reports infeasible when only 3h free exists before deadline for a 5h task, with 0 violating blocks', () => {
    const settings = makeBaseSettings('2026-09-07');
    const now = parseLocalDateTime('2026-09-07T08:00:00');
    // Only 08:00..11:00 (3 hours) free before deadline at 11:00
    const constraints = makeBaseConstraints({
      dailyStartTime: '08:00',
      dailyEndTime: '22:00',
      unavailableSlots: [],
      maxDailyMinutes: 360,
      minBlockMinutes: 30,
      maxBlockMinutes: 120,
      breakMinutes: 0,
    });

    const task5h = makeTask({
      id: 't-5h',
      title: '编译原理大作业',
      deadline: '2026-09-07T11:00:00',
      estimatedMinutes: 300, // 5 hours
      splittable: true,
      priority: 'high',
    });

    const result = solveSchedule({
      tasks: [task5h],
      existingBlocks: [],
      courses: [],
      courseSlots: [],
      fixedEvents: [],
      studyProfiles: {},
      settings,
      constraints,
      now,
    });

    expect(result.blocks).toHaveLength(0);
    expect(result.validation.valid).toBe(true);
    expect(result.infeasible).toHaveLength(1);
    const report = result.infeasible[0];
    expect(report.taskId).toBe('t-5h');
    expect(report.requiredMinutes).toBe(300);
    expect(report.availableMinutes).toBe(180);
    expect(report.reason).toContain('3 小时');
    expect(report.reason).toContain('5 小时');
    expect(report.suggestions.length).toBeGreaterThanOrEqual(1);
  });
});

// ============================================================================
// 4. AC-05: Local Reschedule (20 confirmed blocks + Wed 18:00-22:00 unavailable)
// ============================================================================

describe('AC-05: Minimal-disturbance local reschedule & full-week reschedule', () => {
  it('moves ONLY blocks conflicting with Wed 18:00-22:00 and keeps all other confirmed blocks untouched', () => {
    const settings = makeBaseSettings('2026-09-07'); // Mon 2026-09-07, Wed 2026-09-09
    const now = parseLocalDateTime('2026-09-07T08:00:00');
    const constraints = makeBaseConstraints({
      dailyStartTime: '08:00',
      dailyEndTime: '22:00',
      unavailableSlots: [
        { id: 'lunch', label: '午休', dayOfWeek: null, date: null, startTime: '12:00', endTime: '13:30' },
      ],
      maxDailyMinutes: 360,
      minBlockMinutes: 60,
      maxBlockMinutes: 60,
      breakMinutes: 15,
    });

    // Build 20 distinct confirmed 60-min tasks across Mon..Fri (4 blocks/day)
    // On Wed (2026-09-09), specifically place 2 blocks inside 18:00-22:00 (18:30-19:30 and 20:00-21:00)
    const tasks: Task[] = [];
    const confirmedBlocks: Block[] = [];
    const daySlotTimes: Record<number, Array<[string, string]>> = {
      0: [['08:00', '09:00'], ['09:15', '10:15'], ['14:00', '15:00'], ['15:15', '16:15']], // Mon
      1: [['08:00', '09:00'], ['09:15', '10:15'], ['14:00', '15:00'], ['15:15', '16:15']], // Tue
      2: [['08:00', '09:00'], ['09:15', '10:15'], ['18:30', '19:30'], ['20:00', '21:00']], // Wed (2 conflict!)
      3: [['08:00', '09:00'], ['09:15', '10:15'], ['14:00', '15:00'], ['15:15', '16:15']], // Thu
      4: [['08:00', '09:00'], ['09:15', '10:15'], ['14:00', '15:00'], ['15:15', '16:15']], // Fri
    };

    let idx = 0;
    const expectedConflictIds: string[] = [];
    for (let dayOffset = 0; dayOffset < 5; dayOffset++) {
      const dayDate = addDays(parseLocalDate('2026-09-07'), dayOffset);
      for (const [sTime, eTime] of daySlotTimes[dayOffset]) {
        idx++;
        const taskId = `t-${idx}`;
        const blockId = `b-${idx}`;
        tasks.push(
          makeTask({
            id: taskId,
            title: `任务${idx}`,
            deadline: '2026-09-13T22:00:00',
            estimatedMinutes: 60,
            splittable: false,
            status: 'scheduled',
          })
        );
        confirmedBlocks.push({
          id: blockId,
          taskId,
          startTime: formatLocalDateTime(combineDateAndTime(dayDate, sTime)),
          endTime: formatLocalDateTime(combineDateAndTime(dayDate, eTime)),
          status: 'confirmed',
          reasonText: '已确认安排',
          reasonFactors: ['priority_medium'],
          userMoved: false,
        });
        if (dayOffset === 2 && (sTime === '18:30' || sTime === '20:00')) {
          expectedConflictIds.push(blockId);
        }
      }
    }
    expect(confirmedBlocks).toHaveLength(20);
    expect(expectedConflictIds).toHaveLength(2);

    // Add Wednesday 18:00-22:00 unavailable slot
    const updatedConstraints: Constraints = {
      ...constraints,
      unavailableSlots: [
        ...constraints.unavailableSlots,
        {
          id: 'wed-evening',
          label: '周三晚不可用',
          dayOfWeek: 3,
          date: null,
          startTime: '18:00',
          endTime: '22:00',
        },
      ],
    };

    const detectedConflicts = findConflictingBlockIds({
      blocks: confirmedBlocks,
      tasks,
      courses: [],
      courseSlots: [],
      fixedEvents: [],
      settings,
      constraints: updatedConstraints,
      now,
    });
    expect(detectedConflicts.sort()).toEqual(expectedConflictIds.sort());

    const { result, diff } = localReschedule({
      tasks,
      blocks: confirmedBlocks,
      courses: [],
      courseSlots: [],
      fixedEvents: [],
      studyProfiles: {},
      settings,
      constraints: updatedConstraints,
      now,
    });

    expect(result.validation.valid).toBe(true);
    expect(result.infeasible).toHaveLength(0);
    expect(diff.moved).toHaveLength(2);
    expect(diff.unchanged).toHaveLength(18);
    expect(diff.removed).toHaveLength(0);
    expect(diff.added).toHaveLength(0);

    // Verify all 18 non-conflicting blocks retained EXACT original startTime and endTime
    const proposedById = new Map(diff.proposedBlocks.map((b) => [b.id, b]));
    for (const orig of confirmedBlocks) {
      const updated = proposedById.get(orig.id)!;
      expect(updated).toBeDefined();
      if (expectedConflictIds.includes(orig.id)) {
        // Moved out of Wed 18:00-22:00
        const wedStart = parseLocalDateTime('2026-09-09T18:00:00');
        const wedEnd = parseLocalDateTime('2026-09-09T22:00:00');
        expect(overlaps(updated.startTime, updated.endTime, wedStart, wedEnd)).toBe(false);
      } else {
        expect(updated.startTime).toBe(orig.startTime);
        expect(updated.endTime).toBe(orig.endTime);
      }
    }
  });

  it('never moves locked blocks and reports locked conflicts separately; fullWeekReschedule preserves other weeks', () => {
    const settings = makeBaseSettings('2026-09-07');
    const now = parseLocalDateTime('2026-09-07T08:00:00');
    const constraints = makeBaseConstraints({ unavailableSlots: [], breakMinutes: 15 });

    const tasks = [
      makeTask({ id: 't-locked', title: '锁定任务', estimatedMinutes: 60, deadline: '2026-09-13T22:00:00' }),
      makeTask({ id: 't-w1', title: '本周任务', estimatedMinutes: 60, deadline: '2026-09-13T22:00:00' }),
      makeTask({ id: 't-w2', title: '下周任务', estimatedMinutes: 60, deadline: '2026-09-20T22:00:00' }),
    ];

    const blocks: Block[] = [
      {
        id: 'b-locked',
        taskId: 't-locked',
        startTime: '2026-09-09T19:00:00',
        endTime: '2026-09-09T20:00:00',
        status: 'locked',
        reasonText: '锁定',
        reasonFactors: [],
        userMoved: true,
      },
      {
        id: 'b-w1',
        taskId: 't-w1',
        startTime: '2026-09-10T15:00:00',
        endTime: '2026-09-10T16:00:00',
        status: 'confirmed',
        reasonText: '本周确认',
        reasonFactors: [],
        userMoved: false,
      },
      {
        id: 'b-w2',
        taskId: 't-w2',
        startTime: '2026-09-15T10:00:00', // Week 2
        endTime: '2026-09-15T11:00:00',
        status: 'confirmed',
        reasonText: '下周确认',
        reasonFactors: [],
        userMoved: false,
      },
    ];

    // Add Wed evening unavailable overlapping locked block
    const updatedConstraints = makeBaseConstraints({
      unavailableSlots: [
        { id: 'u-wed', label: '周三晚', dayOfWeek: 3, date: null, startTime: '18:00', endTime: '22:00' },
      ],
    });
    expect(
      findConflictingBlockIds({
        blocks,
        tasks,
        courses: [],
        courseSlots: [],
        fixedEvents: [],
        settings,
        constraints: updatedConstraints,
        now,
      })
    ).toEqual([]);
    expect(
      findLockedConflictingBlockIds({
        blocks,
        tasks,
        courses: [],
        courseSlots: [],
        fixedEvents: [],
        settings,
        constraints: updatedConstraints,
        now,
      })
    ).toEqual(['b-locked']);

    // Full-week reschedule on Week 1 (with no Wed conflict): keeps locked b-locked and Week 2 b-w2 fixed
    const { diff } = fullWeekReschedule({
      tasks,
      blocks,
      courses: [],
      courseSlots: [],
      fixedEvents: [],
      studyProfiles: {},
      settings,
      constraints,
      now,
      weekStartDate: parseLocalDate('2026-09-09'), // Wednesday of Week 1
    });

    const byId = new Map(diff.proposedBlocks.map((b) => [b.id, b]));
    expect(byId.get('b-locked')!.startTime).toBe('2026-09-09T19:00:00');
    expect(byId.get('b-w2')!.startTime).toBe('2026-09-15T10:00:00');
    expect(diff.validation.valid).toBe(true);
  });
});

// ============================================================================
// 5. AC-08: Dynamic Constraint Changes (maxDailyMinutes 360 -> 180 -> 360)
// ============================================================================

describe('AC-08: Custom constraints take effect immediately', () => {
  it('enforces maxDailyMinutes 360 -> 180 and restores capacity when reverted to 360', () => {
    const settings = makeBaseSettings('2026-09-07');
    const now = parseLocalDateTime('2026-09-07T08:00:00');

    // 6 tasks x 120 min = 720 min total, all due within 2 days (Mon & Tue)
    // At 360 min/day -> 2 days * 360 = 720 min -> ALL 6 tasks fit!
    // At 180 min/day -> 2 days * 180 = 360 min -> max 3 tasks fit, every day <= 180 min!
    const tasks: Task[] = Array.from({ length: 6 }, (_, i) =>
      makeTask({
        id: `cap-t-${i + 1}`,
        title: `高强度任务${i + 1}`,
        deadline: '2026-09-08T22:00:00',
        estimatedMinutes: 120,
        splittable: true,
        priority: i < 3 ? 'high' : 'medium',
      })
    );

    const constraints360 = makeBaseConstraints({
      maxDailyMinutes: 360,
      bufferRatio: 0,
      unavailableSlots: [],
      breakMinutes: 15,
    });

    const res360 = solveSchedule({
      tasks,
      existingBlocks: [],
      courses: [],
      courseSlots: [],
      fixedEvents: [],
      studyProfiles: {},
      settings,
      constraints: constraints360,
      now,
    });
    expect(res360.validation.valid).toBe(true);
    expect(res360.infeasible).toHaveLength(0);

    // Lower daily cap to 180 min
    const constraints180 = makeBaseConstraints({
      ...constraints360,
      maxDailyMinutes: 180,
    });
    const res180 = solveSchedule({
      tasks,
      existingBlocks: [],
      courses: [],
      courseSlots: [],
      fixedEvents: [],
      studyProfiles: {},
      settings,
      constraints: constraints180,
      now,
    });
    expect(res180.validation.valid).toBe(true);

    // Verify EVERY day total <= 180 min
    const perDay = new Map<string, number>();
    for (const b of res180.blocks) {
      const day = formatLocalDate(parseLocalDateTime(b.startTime));
      perDay.set(day, (perDay.get(day) ?? 0) + minutesBetween(b.startTime, b.endTime));
    }
    for (const [, mins] of perDay.entries()) {
      expect(mins).toBeLessThanOrEqual(180);
    }
    expect(res180.infeasible.length).toBeGreaterThan(0);

    // Restore to 360 -> all 6 tasks fit again
    const resRestored = solveSchedule({
      tasks,
      existingBlocks: [],
      courses: [],
      courseSlots: [],
      fixedEvents: [],
      studyProfiles: {},
      settings,
      constraints: constraints360,
      now,
    });
    expect(resRestored.validation.valid).toBe(true);
    expect(resRestored.infeasible).toHaveLength(0);
    expect(resRestored.blocks).toEqual(res360.blocks);
  });
});

// ============================================================================
// 6. FR-406 Exam Boost, Q2 Unsplittable > maxBlockMinutes, Q9 Containers & No-DDL
// ============================================================================

describe('Domain rules: FR-406 exam boost, Q2 unsplittable cap, Q9 container & no-deadline', () => {
  it('applies FR-406 exam boost within 7 days without mutating task.priority', () => {
    const settings = makeBaseSettings('2026-09-07');
    const now = parseLocalDateTime('2026-09-07T08:00:00');
    const courses: Course[] = [
      { id: 'c-ds', name: '数据结构', color: '#3B82F6', weeklyHours: 4 },
    ];
    const studyProfiles: Record<string, StudyProfile> = {
      'c-ds': {
        courseId: 'c-ds',
        examDate: '2026-09-12', // 5 days away (<= 7)
        targetMinutes: 1800,
        familiarity: 'normal',
        maxWeeklyBlocks: 4,
        enabled: true,
        weeksBeforeExam: 4,
      },
    };

    // Only 60 min free before 10:00 on Day 1 so the boosted study task beats the normal medium task
    const studyTask = makeTask({
      id: 't-study',
      title: '数据结构 冲刺',
      courseId: 'c-ds',
      deadline: '2026-09-07T09:00:00',
      estimatedMinutes: 60,
      splittable: false,
      priority: 'low',
      source: 'study',
    });
    const normalTask = makeTask({
      id: 't-normal',
      title: '普通作业',
      deadline: '2026-09-07T09:00:00',
      estimatedMinutes: 60,
      splittable: false,
      priority: 'medium',
      source: 'manual',
    });

    const constraintsBoostOn = makeBaseConstraints({
      unavailableSlots: [],
      enableExamBoost: true,
    });
    const resBoostOn = solveSchedule({
      tasks: [normalTask, studyTask],
      existingBlocks: [],
      courses,
      courseSlots: [],
      fixedEvents: [],
      studyProfiles,
      settings,
      constraints: constraintsBoostOn,
      now,
    });

    expect(resBoostOn.validation.valid).toBe(true);
    expect(resBoostOn.blocks).toHaveLength(1);
    expect(resBoostOn.blocks[0].taskId).toBe('t-study');
    expect(resBoostOn.blocks[0].reasonFactors).toContain('exam_boost');
    // Original priority MUST NOT be mutated
    expect(studyTask.priority).toBe('low');

    // When enableExamBoost is false, medium normalTask beats low studyTask
    const resBoostOff = solveSchedule({
      tasks: [normalTask, studyTask],
      existingBlocks: [],
      courses,
      courseSlots: [],
      fixedEvents: [],
      studyProfiles,
      settings,
      constraints: makeBaseConstraints({ unavailableSlots: [], enableExamBoost: false }),
      now,
    });
    expect(resBoostOff.blocks).toHaveLength(1);
    expect(resBoostOff.blocks[0].taskId).toBe('t-normal');
  });

  it('reports non-splittable task exceeding maxBlockMinutes as infeasible with actionable suggestion (Q2)', () => {
    const settings = makeBaseSettings('2026-09-07');
    const now = parseLocalDateTime('2026-09-07T08:00:00');
    const constraints = makeBaseConstraints({ maxBlockMinutes: 120 });

    const bigUnsplittable = makeTask({
      id: 't-big',
      title: '整块模拟考试',
      deadline: '2026-09-10T22:00:00',
      estimatedMinutes: 180,
      splittable: false,
      priority: 'high',
    });

    const res = solveSchedule({
      tasks: [bigUnsplittable],
      existingBlocks: [],
      courses: [],
      courseSlots: [],
      fixedEvents: [],
      studyProfiles: {},
      settings,
      constraints,
      now,
    });

    expect(res.blocks).toHaveLength(0);
    expect(res.validation.valid).toBe(true);
    expect(res.infeasible).toHaveLength(1);
    expect(res.infeasible[0].taskId).toBe('t-big');
    expect(res.infeasible[0].suggestions.some((s) => s.includes('可拆分') && s.includes('单块最长时长'))).toBe(true);
  });

  it('skips container parent tasks and schedules no-deadline tasks after deadline tasks (Q9)', () => {
    const settings = makeBaseSettings('2026-09-07');
    const now = parseLocalDateTime('2026-09-07T08:00:00');
    const constraints = makeBaseConstraints({
      unavailableSlots: [],
      maxDailyMinutes: 120,
      breakMinutes: 0,
    });

    const containerParent = makeTask({
      id: 't-parent',
      title: '拆解父任务',
      estimatedMinutes: 240,
      isContainer: true,
      priority: 'high',
    });
    const noDdlHigh = makeTask({
      id: 't-noddl',
      title: '无截止高优任务',
      deadline: null,
      estimatedMinutes: 60,
      splittable: false,
      priority: 'high',
    });
    const withDdlLow = makeTask({
      id: 't-ddl',
      title: '有截止低优任务',
      deadline: '2026-09-09T22:00:00',
      estimatedMinutes: 60,
      splittable: false,
      priority: 'low',
    });

    const res = solveSchedule({
      tasks: [containerParent, noDdlHigh, withDdlLow],
      existingBlocks: [],
      courses: [],
      courseSlots: [],
      fixedEvents: [],
      studyProfiles: {},
      settings,
      constraints,
      now,
    });

    expect(res.validation.valid).toBe(true);
    // Container task MUST NOT be scheduled
    expect(res.blocks.some((b) => b.taskId === 't-parent')).toBe(false);
    expect(res.blocks).toHaveLength(2);
    // Deadline task placed earlier than no-deadline task
    const ddlBlock = res.blocks.find((b) => b.taskId === 't-ddl')!;
    const noDdlBlock = res.blocks.find((b) => b.taskId === 't-noddl')!;
    expect(ddlBlock.startTime <= noDdlBlock.startTime).toBe(true);
  });
});

// ============================================================================
// 7. Real-time Drag / Resize Validation (FR-502: validateSingleBlockMove)
// ============================================================================

describe('FR-502: validateSingleBlockMove real-time drag & resize checks', () => {
  const settings = makeBaseSettings('2026-09-07');
  const now = parseLocalDateTime('2026-09-07T09:00:00');
  const courses: Course[] = [
    { id: 'c1', name: '高等数学', color: '#3B82F6', weeklyHours: 4 },
  ];
  const courseSlots: CourseSlot[] = [
    {
      id: 'cs1',
      courseId: 'c1',
      dayOfWeek: 1, // Mon 08:00-09:40
      startPeriod: 1,
      endPeriod: 2,
      weeks: [1],
      teacher: '李老师',
      location: 'B201',
    },
  ];
  const fixedEvents: FixedEvent[] = [
    {
      id: 'fe1',
      title: '体检',
      type: 'personal',
      startTime: '2026-09-07T14:00:00',
      endTime: '2026-09-07T15:00:00',
      allDay: false,
      source: 'manual',
    },
  ];
  const constraints = makeBaseConstraints({
    dailyStartTime: '08:00',
    dailyEndTime: '22:00',
    unavailableSlots: [
      { id: 'lunch', label: '午休', dayOfWeek: null, date: null, startTime: '12:00', endTime: '13:30' },
    ],
    maxDailyMinutes: 120,
    minBlockMinutes: 30,
    maxBlockMinutes: 120,
    breakMinutes: 15,
    dayNightBoundary: '18:00',
  });
  const tasks: Task[] = [
    makeTask({
      id: 't1',
      title: '白天任务',
      deadline: '2026-09-08T17:00:00',
      estimatedMinutes: 60,
      timePreference: 'day',
    }),
    makeTask({
      id: 't2',
      title: '已有块任务',
      deadline: '2026-09-10T22:00:00',
      estimatedMinutes: 60,
      timePreference: 'any',
    }),
  ];
  const blocks: Block[] = [
    {
      id: 'b1',
      taskId: 't1',
      startTime: '2026-09-07T10:00:00',
      endTime: '2026-09-07T11:00:00',
      status: 'confirmed',
      reasonText: '',
      reasonFactors: [],
      userMoved: false,
    },
    {
      id: 'b2',
      taskId: 't2',
      startTime: '2026-09-08T10:00:00',
      endTime: '2026-09-08T11:00:00',
      status: 'confirmed',
      reasonText: '',
      reasonFactors: [],
      userMoved: false,
    },
  ];

  const checkMove = (newStart: string, newEnd: string) =>
    validateSingleBlockMove({
      blockId: 'b1',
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
    });

  it('accepts a clean move and valid resize', () => {
    expect(checkMove('2026-09-07T15:30:00', '2026-09-07T16:30:00').valid).toBe(true);
    // Valid resize 60m -> 90m within [30, 120] and daily cap 120
    expect(checkMove('2026-09-07T10:00:00', '2026-09-07T11:30:00').valid).toBe(true);
  });

  it('rejects course overlap, fixed event overlap, unavailable overlap, and outside daily window', () => {
    const courseRes = checkMove('2026-09-07T09:00:00', '2026-09-07T10:00:00');
    expect(courseRes.valid).toBe(false);
    expect(courseRes.violations.some((v) => v.code === 'OCCUPIES_COURSE')).toBe(true);

    const feRes = checkMove('2026-09-07T14:30:00', '2026-09-07T15:30:00');
    expect(feRes.valid).toBe(false);
    expect(feRes.violations.some((v) => v.code === 'OCCUPIES_FIXED_EVENT')).toBe(true);

    const unavailRes = checkMove('2026-09-07T12:00:00', '2026-09-07T13:00:00');
    expect(unavailRes.valid).toBe(false);
    expect(unavailRes.violations.some((v) => v.code === 'OCCUPIES_UNAVAILABLE')).toBe(true);

    const outsideRes = checkMove('2026-09-08T07:00:00', '2026-09-08T08:00:00');
    expect(outsideRes.valid).toBe(false);
    expect(outsideRes.violations.some((v) => v.code === 'OUTSIDE_DAILY_WINDOW')).toBe(true);
  });

  it('rejects past time, deadline violation, time preference violation, break violation, overlap, daily cap, and invalid duration', () => {
    const pastRes = checkMove('2026-09-07T08:00:00', '2026-09-07T09:00:00');
    expect(pastRes.violations.some((v) => v.code === 'IN_THE_PAST')).toBe(true);

    const ddlRes = checkMove('2026-09-08T16:30:00', '2026-09-08T17:30:00');
    expect(ddlRes.violations.some((v) => v.code === 'EXCEEDS_DEADLINE')).toBe(true);

    const prefRes = checkMove('2026-09-07T18:30:00', '2026-09-07T19:30:00');
    expect(prefRes.violations.some((v) => v.code === 'TIME_PREFERENCE_VIOLATION')).toBe(true);

    const overlapRes = checkMove('2026-09-08T10:30:00', '2026-09-08T11:30:00');
    expect(overlapRes.violations.some((v) => v.code === 'BLOCK_OVERLAP')).toBe(true);

    // Adjacent to b2 (10:00-11:00) with only 5 min gap < 15 min breakMinutes
    const breakRes = checkMove('2026-09-08T11:05:00', '2026-09-08T12:00:00');
    expect(breakRes.violations.some((v) => v.code === 'BREAK_VIOLATION')).toBe(true);

    // Resize to 15 min (< min 30) and 150 min (> max 120)
    const tooShort = checkMove('2026-09-07T10:00:00', '2026-09-07T10:15:00');
    expect(tooShort.violations.some((v) => v.code === 'INVALID_DURATION')).toBe(true);

    const tooLong = checkMove('2026-09-07T09:45:00', '2026-09-07T12:15:00');
    expect(tooLong.violations.some((v) => v.code === 'INVALID_DURATION')).toBe(true);

    // Moving b1 onto 2026-09-08 resized to 90m -> 60m (b2) + 90m (b1) = 150m > dailyCap 120m
    const capRes = checkMove('2026-09-08T14:00:00', '2026-09-08T15:30:00');
    expect(capRes.violations.some((v) => v.code === 'EXCEEDS_DAILY_CAP')).toBe(true);
  });

  it('validates TASK_DURATION_MISMATCH, UNSPLITTABLE_SPLIT, and exact short-remainder allowance', () => {
    const c = makeBaseConstraints({
      minBlockMinutes: 60,
      maxBlockMinutes: 90,
      unavailableSlots: [],
      breakMinutes: 15,
    });
    const unsplittable = makeTask({
      id: 't-u',
      title: '不可拆任务',
      estimatedMinutes: 90,
      splittable: false,
    });
    const splitRemTask = makeTask({
      id: 't-rem',
      title: '100分钟余量任务',
      estimatedMinutes: 100,
      splittable: true,
    });

    // Splitting an unsplittable task -> UNSPLITTABLE_SPLIT + INVALID_DURATION (45 < 60)
    const badSplit = validateSchedule({
      blocks: [
        {
          id: 'bu1',
          taskId: 't-u',
          startTime: '2026-09-07T10:00:00',
          endTime: '2026-09-07T10:45:00',
          status: 'draft',
          reasonText: '',
          reasonFactors: [],
          userMoved: false,
        },
        {
          id: 'bu2',
          taskId: 't-u',
          startTime: '2026-09-07T11:00:00',
          endTime: '2026-09-07T11:45:00',
          status: 'draft',
          reasonText: '',
          reasonFactors: [],
          userMoved: false,
        },
      ],
      tasks: [unsplittable],
      courses: [],
      courseSlots: [],
      fixedEvents: [],
      settings,
      constraints: c,
      now,
    });
    expect(badSplit.valid).toBe(false);
    expect(badSplit.violations.some((v) => v.code === 'UNSPLITTABLE_SPLIT')).toBe(true);

    // Mismatched duration (60m placed for 90m task) -> TASK_DURATION_MISMATCH
    const mismatch = validateSchedule({
      blocks: [
        {
          id: 'bm1',
          taskId: 't-u',
          startTime: '2026-09-07T10:00:00',
          endTime: '2026-09-07T11:00:00',
          status: 'draft',
          reasonText: '',
          reasonFactors: [],
          userMoved: false,
        },
      ],
      tasks: [unsplittable],
      courses: [],
      courseSlots: [],
      fixedEvents: [],
      settings,
      constraints: c,
      now,
    });
    expect(mismatch.valid).toBe(false);
    expect(mismatch.violations.some((v) => v.code === 'TASK_DURATION_MISMATCH')).toBe(true);

    // 100m task with min=60, max=90 -> 60m + 40m is a valid exact remainder split
    const validRem = validateSchedule({
      blocks: [
        {
          id: 'br1',
          taskId: 't-rem',
          startTime: '2026-09-07T10:00:00',
          endTime: '2026-09-07T11:00:00',
          status: 'draft',
          reasonText: '',
          reasonFactors: [],
          userMoved: false,
        },
        {
          id: 'br2',
          taskId: 't-rem',
          startTime: '2026-09-08T10:00:00',
          endTime: '2026-09-08T10:40:00',
          status: 'draft',
          reasonText: '',
          reasonFactors: [],
          userMoved: false,
        },
      ],
      tasks: [splitRemTask],
      courses: [],
      courseSlots: [],
      fixedEvents: [],
      settings,
      constraints: c,
      now,
    });
    expect(validRem.valid).toBe(true);
    expect(validRem.violations).toEqual([]);
  });
});
