import { describe, expect, it } from 'vitest';
import {
  addDays,
  combineDateAndTime,
  diffDays,
  formatLocalDate,
  formatLocalDateTime,
  getDayOfWeek,
  getWeekMonday,
  getWeekNumberForDate,
  minutesBetween,
  overlaps,
  parseLocalDate,
  parseLocalDateTime,
  timeStrToMinutes,
} from '../src/core/dateUtils';
import {
  COURSE_COLOR_PALETTE,
  DEFAULT_PERIODS,
  FAMILIARITY_COEFFICIENTS,
  type AdjustmentPlan,
  type ParsedTaskDraft,
  type TaskSplitSuggestion,
} from '../src/core/types';
import {
  parseWakeUpCsv,
  parseWeeksExpression,
  SAMPLE_WAKEUP_CSV,
  SAMPLE_WAKEUP_CSV_WITH_ISSUES,
} from '../src/core/parsers/wakeupCsv';
import {
  parseWakeUpIcs,
  SAMPLE_WAKEUP_ICS,
} from '../src/core/parsers/wakeupIcs';
import { createDemoState } from '../src/core/demo/demoData';
import {
  DEMO_AI_PROMPTS,
  matchReplayResponse,
} from '../src/core/demo/replayLibrary';
import {
  applyIncreaseDailyLimit,
  computeCourseGapReport,
} from '../src/core/study/estimator';

function toIcsUtcString(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(
      date.getUTCDate()
    )}` +
    `T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(
      date.getUTCSeconds()
    )}Z`
  );
}

describe('M1 WakeUp CSV Parser (AC-01)', () => {
  describe('parseWeeksExpression', () => {
    it('expands continuous range, single weeks, and fullwidth characters', () => {
      expect(parseWeeksExpression('1-16').weeks).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16,
      ]);
      expect(parseWeeksExpression('4').weeks).toEqual([4]);
      expect(parseWeeksExpression('第4周').weeks).toEqual([4]);
      expect(parseWeeksExpression('１－６').weeks).toEqual([1, 2, 3, 4, 5, 6]);
      expect(parseWeeksExpression('３～８双').weeks).toEqual([4, 6, 8]);
    });

    it('supports odd/even parity and multi-segment separators (、, ;)', () => {
      expect(parseWeeksExpression('1-5、7-11单').weeks).toEqual([
        1, 2, 3, 4, 5, 7, 9, 11,
      ]);
      expect(parseWeeksExpression('3-8双').weeks).toEqual([4, 6, 8]);
      expect(parseWeeksExpression('1-16周(双)').weeks).toEqual([
        2, 4, 6, 8, 10, 12, 14, 16,
      ]);
      expect(parseWeeksExpression('1-16(单)').weeks).toEqual([
        1, 3, 5, 7, 9, 11, 13, 15,
      ]);
      expect(parseWeeksExpression('1-3, 5; 7-9单').weeks).toEqual([
        1, 2, 3, 5, 7, 9,
      ]);
      // Deduplicates and sorts overlapping segments
      expect(parseWeeksExpression('7, 1-4、2-5').weeks).toEqual([
        1, 2, 3, 4, 5, 7,
      ]);
    });

    it('rejects out-of-range [1, 30], inverted ranges, and invalid tokens', () => {
      expect(parseWeeksExpression('0-5').error).toBeDefined();
      expect(parseWeeksExpression('1-31').error).toBeDefined();
      expect(parseWeeksExpression('35').error).toBeDefined();
      expect(parseWeeksExpression('10-5').error).toBeDefined();
      expect(parseWeeksExpression('4-4单').error).toBeDefined();
      expect(parseWeeksExpression('待定').error).toBeDefined();
      expect(parseWeeksExpression('').error).toBeDefined();
    });
  });

  describe('parseWakeUpCsv', () => {
    it('parses SAMPLE_WAKEUP_CSV cleanly with 6 CS courses and zero unparsed rows', () => {
      const res = parseWakeUpCsv(SAMPLE_WAKEUP_CSV);
      expect(res.unparsed).toHaveLength(0);
      expect(res.slots.length).toBeGreaterThanOrEqual(10);

      const courseNames = new Set(res.slots.map((s) => s.courseName));
      expect(courseNames.size).toBe(6);
      expect(courseNames.has('数据结构')).toBe(true);
      expect(courseNames.has('计算机组成原理')).toBe(true);

      // Verify multi-segment odd week parsing & "无" -> ""
      const osOdd = res.slots.find(
        (s) => s.courseName === '操作系统' && s.dayOfWeek === 1
      );
      expect(osOdd?.weeks).toEqual([1, 2, 3, 4, 5, 7, 9, 11]);

      const engTue = res.slots.find(
        (s) => s.courseName === '大学英语' && s.dayOfWeek === 2
      );
      expect(engTue?.location).toBe('');

      const engThu = res.slots.find(
        (s) => s.courseName === '大学英语' && s.dayOfWeek === 4
      );
      expect(engThu?.teacher).toBe('');
      expect(engThu?.weeks).toEqual([4]);
    });

    it('captures both intentional invalid rows in SAMPLE_WAKEUP_CSV_WITH_ISSUES with raw preserved', () => {
      const res = parseWakeUpCsv(SAMPLE_WAKEUP_CSV_WITH_ISSUES);
      const cleanRes = parseWakeUpCsv(SAMPLE_WAKEUP_CSV);

      expect(res.slots).toHaveLength(cleanRes.slots.length);
      expect(res.unparsed).toHaveLength(2);
      expect(res.unparsed[0].raw).toContain('人工智能导论');
      expect(res.unparsed[0].reason).toContain('1-30');
      expect(res.unparsed[1].raw).toContain('数据库系统原理');
      expect(res.unparsed[1].reason).toContain('大于');
    });

    it('strips UTF-8 BOM, ignores blank lines, handles reordered headers, quoted commas, and fullwidth digits', () => {
      const csv = [
        '\uFEFF周数,地点,课程名称,结束节数,开始节数,星期,老师',
        '',
        '"1-5、7-11单","教三, 201室","算法设计,高阶",６,５,３,无',
        '   ',
        '1-16,信工楼-101,编译原理,4,3,２,刘老师',
      ].join('\r\n');

      const res = parseWakeUpCsv(csv);
      expect(res.unparsed).toHaveLength(0);
      expect(res.slots).toHaveLength(2);

      expect(res.slots[0]).toMatchObject({
        courseName: '算法设计,高阶',
        dayOfWeek: 3,
        startPeriod: 5,
        endPeriod: 6,
        weeks: [1, 2, 3, 4, 5, 7, 9, 11],
        teacher: '',
        location: '教三, 201室',
        sourceLine: 3,
      });

      expect(res.slots[1]).toMatchObject({
        courseName: '编译原理',
        dayOfWeek: 2,
        startPeriod: 3,
        endPeriod: 4,
        teacher: '刘老师',
        location: '信工楼-101',
        sourceLine: 5,
      });
    });
  });
});

describe('M1 WakeUp ICS Parser (AC-02)', () => {
  const termStart = '2026-09-07'; // Monday of Week 1

  it('parses SAMPLE_WAKEUP_ICS with RRULE, ignores VALARM, emits all-day FixedEvent, and flags cross-term event', () => {
    const res = parseWakeUpIcs(SAMPLE_WAKEUP_ICS, termStart, DEFAULT_PERIODS);

    // 4 course slots: DS, CO, OS (odd), SE
    expect(res.slots).toHaveLength(4);

    const ds = res.slots.find((s) => s.courseName === '数据结构');
    expect(ds).toBeDefined();
    expect(ds).toMatchObject({
      dayOfWeek: 1,
      startPeriod: 1,
      endPeriod: 2,
      location: '教三-201',
      teacher: '张明',
    });
    expect(ds?.weeks).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16,
    ]);

    const os = res.slots.find((s) => s.courseName === '操作系统');
    expect(os?.weeks).toEqual([1, 3, 5, 7, 9, 11, 13, 15]);

    // All-day event -> fixedEvents
    expect(res.fixedEvents).toHaveLength(1);
    expect(res.fixedEvents?.[0]).toMatchObject({
      title: '全校体测日',
      allDay: true,
      startTime: '2026-09-19T00:00:00',
      endTime: '2026-09-19T23:59:59',
      location: '西区体育场',
    });

    // Cross-term event -> unparsed with raw summary/date preserved (AC-02)
    expect(res.unparsed).toHaveLength(1);
    expect(res.unparsed[0].raw).toContain('暑期小学期实训答辩');
    expect(res.unparsed[0].raw).toContain('2026-08-20');
  });

  it('unfolds RFC 5545 folded lines, handles UTC (Z) & TZID, RRULE BYDAY + EXDATE, and merges repeated instances', () => {
    const localStart = new Date(2026, 8, 7, 8, 0, 0); // Mon Week 1 08:00 local
    const localEnd = new Date(2026, 8, 7, 9, 40, 0); // Mon Week 1 09:40 local
    const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone;

    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      // Event 1: UTC timestamps + folded SUMMARY + EXDATE excluding Week 2
      'BEGIN:VEVENT',
      'SUMMARY:计算机网',
      ' 络原理',
      `DTSTART:${toIcsUtcString(localStart)}`,
      `DTEND:${toIcsUtcString(localEnd)}`,
      'LOCATION:教四-301',
      'RRULE:FREQ=WEEKLY;COUNT=4',
      `EXDATE:${toIcsUtcString(addDays(localStart, 7))}`,
      'END:VEVENT',
      // Event 2: TZID + BYDAY=MO,WE with UNTIL
      'BEGIN:VEVENT',
      'SUMMARY:离散数学',
      `DTSTART;TZID=${localTz}:20260907T100000`,
      `DTEND;TZID=${localTz}:20260907T114000`,
      'LOCATION:主楼-202',
      'RRULE:FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=20260916T235959',
      'END:VEVENT',
      // Events 3 & 4: Two standalone VEVENTs that should merge into 1 slot with weeks [1, 3]
      'BEGIN:VEVENT',
      'SUMMARY:线性代数',
      'DTSTART:20260908T140000',
      'DTEND:20260908T154000',
      'LOCATION:教一-101',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'SUMMARY:线性代数',
      'DTSTART:20260922T140000',
      'DTEND:20260922T154000',
      'LOCATION:教一-101',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const res = parseWakeUpIcs(ics, termStart, DEFAULT_PERIODS);
    expect(res.unparsed).toHaveLength(0);

    const net = res.slots.find((s) => s.courseName === '计算机网络原理');
    expect(net).toBeDefined();
    expect(net?.weeks).toEqual([1, 3, 4]); // Week 2 excluded by EXDATE
    expect(net?.startPeriod).toBe(1);
    expect(net?.endPeriod).toBe(2);

    const discreteMon = res.slots.find(
      (s) => s.courseName === '离散数学' && s.dayOfWeek === 1
    );
    const discreteWed = res.slots.find(
      (s) => s.courseName === '离散数学' && s.dayOfWeek === 3
    );
    expect(discreteMon?.weeks).toEqual([1, 2]);
    expect(discreteWed?.weeks).toEqual([1, 2]);

    const linalg = res.slots.find((s) => s.courseName === '线性代数');
    expect(linalg?.weeks).toEqual([1, 3]);
  });

  it('handles ±10 min period snapping, out-of-tolerance rejection, and missing DTEND fallback', () => {
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      // Snaps +8 min start (08:08 -> 08:00) and -5 min end (09:35 -> 09:40)
      'BEGIN:VEVENT',
      'SUMMARY:微机原理',
      'DTSTART:20260907T080800',
      'DTEND:20260907T093500',
      'LOCATION:实验楼-204',
      'END:VEVENT',
      // Outside ±10 min tolerance (08:20) -> unparsed
      'BEGIN:VEVENT',
      'SUMMARY:非常规讲座',
      'DTSTART:20260908T082000',
      'DTEND:20260908T094000',
      'END:VEVENT',
      // Missing DTEND -> defaults to 1 period AND records unparsed confirmation entry
      'BEGIN:VEVENT',
      'SUMMARY:形势与政策',
      'DTSTART:20260909T100000',
      'LOCATION:礼堂',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const res = parseWakeUpIcs(ics, termStart, DEFAULT_PERIODS);

    const micro = res.slots.find((s) => s.courseName === '微机原理');
    expect(micro).toMatchObject({
      startPeriod: 1,
      endPeriod: 2,
      weeks: [1],
    });
    expect(micro?.note).toContain('吸附');

    const missingEndSlot = res.slots.find((s) => s.courseName === '形势与政策');
    expect(missingEndSlot).toMatchObject({
      startPeriod: 3,
      endPeriod: 3,
      needsReview: true,
    });

    // Both the out-of-tolerance event and the missing-DTEND event appear in unparsed
    expect(res.unparsed).toHaveLength(2);
    expect(res.unparsed.some((u) => u.raw.includes('非常规讲座'))).toBe(true);
    expect(res.unparsed.some((u) => u.raw.includes('形势与政策'))).toBe(true);
  });

  it('parses real WakeUp-style 3-line DESCRIPTION (periods/location/teacher) with custom bell times, UTC UNTIL, and VALARM DESCRIPTION', () => {
    const wakeupRealStyleIcs = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//YZune//WakeUpSchedule//EN',
      'BEGIN:VEVENT',
      'SUMMARY:计算机组成原理',
      'DTSTART;TZID=Asia/Shanghai:20260831T101000',
      'DTEND;TZID=Asia/Shanghai:20260831T120000',
      'RRULE:FREQ=WEEKLY;UNTIL=20260920T160000Z;INTERVAL=1',
      'LOCATION:工学馆231(示例) 张三',
      'DESCRIPTION:第3 - 4节\\n工学馆231(示例)\\n张三',
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      'TRIGGER;RELATED=START:-PT20M',
      'DESCRIPTION:计算机组成原理@工学馆231(示例)\\n',
      'END:VALARM',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'SUMMARY:操作系统',
      'DTSTART;TZID=Asia/Shanghai:20260907T133000',
      'DTEND;TZID=Asia/Shanghai:20260907T152000',
      'RRULE:FREQ=WEEKLY;UNTIL=20260920T160000Z;INTERVAL=1',
      'LOCATION:教二105(示例) 李四',
      'DESCRIPTION:第5 - 6节\\n教二105(示例)\\n李四',
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      'DESCRIPTION:VALARM应被忽略\\n',
      'END:VALARM',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const res = parseWakeUpIcs(wakeupRealStyleIcs, '2026-08-31', DEFAULT_PERIODS);
    expect(res.unparsed).toHaveLength(0);
    expect(res.slots).toHaveLength(2);

    const co = res.slots.find((s) => s.courseName === '计算机组成原理');
    expect(co).toMatchObject({
      dayOfWeek: 1,
      startPeriod: 3,
      endPeriod: 4,
      location: '工学馆231(示例)',
      teacher: '张三',
      weeks: [1, 2, 3],
    });

    const os = res.slots.find((s) => s.courseName === '操作系统');
    expect(os).toMatchObject({
      dayOfWeek: 1,
      startPeriod: 5,
      endPeriod: 6,
      location: '教二105(示例)',
      teacher: '李四',
      weeks: [2, 3],
    });
  });
});

describe('Demo Data Generator (FR-603, Q12)', () => {
  it('anchors Week 10 dynamically for any presentation date and creates valid non-overlapping schedule', () => {
    const testDates = [
      new Date(2026, 10, 11, 10, 0, 0), // Wed
      new Date(2026, 0, 4, 15, 30, 0), // Sun near year boundary
      new Date(2027, 4, 17, 9, 0, 0), // Mon
    ];

    for (const now of testDates) {
      const state = createDemoState(now);

      // Week 10 anchor check
      expect(
        getWeekNumberForDate(now, state.settings.termStartDate)
      ).toBe(10);
      expect(state.settings.currentWeek).toBe(10);

      // 6 distinct courses with distinct palette colors
      expect(state.courses).toHaveLength(6);
      const colors = new Set(state.courses.map((c) => c.color));
      expect(colors.size).toBe(6);
      for (const c of state.courses) {
        expect(COURSE_COLOR_PALETTE).toContain(c.color);
      }

      // Thursday afternoon course exists in Week 10 (for "周四下午没课了")
      const thuAfternoon = state.courseSlots.find(
        (s) =>
          s.dayOfWeek === 4 &&
          s.startPeriod >= 5 &&
          s.startPeriod <= 8 &&
          s.weeks.includes(10)
      );
      expect(thuAfternoon).toBeDefined();

      // StudyProfile for 数据结构: 2 days to exam, 30h target, normal (0.5), 4h invested -> 11h remaining with guaranteed visible gap
      const dsCourse = state.courses.find((c) => c.name === '数据结构')!;
      const dsProfile = state.studyProfiles[dsCourse.id];
      expect(dsProfile).toBeDefined();
      expect(dsProfile.enabled).toBe(true);
      expect(dsProfile.targetMinutes).toBe(1800);
      expect(dsProfile.familiarity).toBe('normal');
      expect(dsProfile.maxWeeklyBlocks).toBe(4);
      expect(dsProfile.weeksBeforeExam).toBe(4);
      expect(diffDays(now, parseLocalDate(dsProfile.examDate!))).toBe(2);

      const gapBefore = computeCourseGapReport({
        course: dsCourse,
        profile: dsProfile,
        courses: state.courses,
        courseSlots: state.courseSlots,
        fixedEvents: state.fixedEvents,
        tasks: state.tasks,
        blocks: state.blocks,
        settings: state.settings,
        constraints: state.constraints,
        now,
      });
      expect(gapBefore.remainingMinutes).toBe(660);
      expect(gapBefore.gapMinutes).toBeGreaterThan(0);
      expect(gapBefore.canCover).toBe(false);

      const gapAfterPlus1h = computeCourseGapReport({
        course: dsCourse,
        profile: dsProfile,
        courses: state.courses,
        courseSlots: state.courseSlots,
        fixedEvents: state.fixedEvents,
        tasks: state.tasks,
        blocks: state.blocks,
        settings: state.settings,
        constraints: applyIncreaseDailyLimit(state.constraints, 60),
        now,
      });
      expect(gapAfterPlus1h.gapMinutes).toBeLessThan(gapBefore.gapMinutes);

      const dsCompletedBlocks = state.blocks.filter((b) => {
        const t = state.tasks.find((task) => task.id === b.taskId);
        return t?.courseId === dsCourse.id && b.status === 'completed';
      });
      const investedMins = dsCompletedBlocks.reduce(
        (sum, b) => sum + (b.actualMinutes ?? minutesBetween(b.startTime, b.endTime)),
        0
      );
      expect(investedMins).toBe(240);
      const remaining = Math.max(
        0,
        dsProfile.targetMinutes * (1 - FAMILIARITY_COEFFICIENTS[dsProfile.familiarity]) -
          investedMins
      );
      expect(remaining).toBe(660); // 11h

      // 5 tasks covering completed, scheduled, pending
      expect(state.tasks).toHaveLength(5);
      const statuses = new Set(state.tasks.map((t) => t.status));
      expect(statuses.has('completed')).toBe(true);
      expect(statuses.has('scheduled')).toBe(true);
      expect(statuses.has('pending')).toBe(true);

      // Default lunch unavailable slot 12:00-13:30
      expect(
        state.constraints.unavailableSlots.some(
          (u) => u.startTime === '12:00' && u.endTime === '13:30'
        )
      ).toBe(true);

      // Wednesday evening has at least 1 confirmed block (for AC-12 "周三晚上不行")
      const wedEveningBlocks = state.blocks.filter((b) => {
        if (b.status !== 'confirmed') return false;
        const start = parseLocalDateTime(b.startTime);
        return getDayOfWeek(start) === 3 && start.getHours() >= 18;
      });
      expect(wedEveningBlocks.length).toBeGreaterThanOrEqual(1);

      // Verify ZERO constraint violations across all blocks
      const periodsMap = new Map(
        state.settings.periods.map((p) => [p.period, p])
      );
      const dailyTotals = new Map<string, number>();

      for (let i = 0; i < state.blocks.length; i++) {
        const b = state.blocks[i];
        const task = state.tasks.find((t) => t.id === b.taskId)!;
        expect(task).toBeDefined();

        const bStart = parseLocalDateTime(b.startTime);
        const bEnd = parseLocalDateTime(b.endTime);
        const dur = minutesBetween(bStart, bEnd);
        const dateStr = formatLocalDate(bStart);
        const dow = getDayOfWeek(bStart);
        const week = getWeekNumberForDate(bStart, state.settings.termStartDate);

        // Duration, granularity, daily window, deadline, preference
        expect(dur).toBeGreaterThanOrEqual(state.constraints.minBlockMinutes);
        expect(dur).toBeLessThanOrEqual(state.constraints.maxBlockMinutes);
        expect(dur % state.constraints.slotGranularityMinutes).toBe(0);
        if (task.deadline) {
          expect(bEnd.getTime()).toBeLessThanOrEqual(
            parseLocalDateTime(task.deadline).getTime()
          );
        }
        const startMin = bStart.getHours() * 60 + bStart.getMinutes();
        const endMin = bEnd.getHours() * 60 + bEnd.getMinutes();
        expect(startMin).toBeGreaterThanOrEqual(
          timeStrToMinutes(state.constraints.dailyStartTime)
        );
        expect(endMin).toBeLessThanOrEqual(
          timeStrToMinutes(state.constraints.dailyEndTime)
        );
        if (task.timePreference === 'day') {
          expect(endMin).toBeLessThanOrEqual(18 * 60);
        }

        // No overlap with other blocks & respect breakMinutes
        for (let j = i + 1; j < state.blocks.length; j++) {
          const other = state.blocks[j];
          expect(
            overlaps(b.startTime, b.endTime, other.startTime, other.endTime)
          ).toBe(false);
          if (formatLocalDate(parseLocalDateTime(other.startTime)) === dateStr) {
            const gap1 = minutesBetween(b.endTime, other.startTime);
            const gap2 = minutesBetween(other.endTime, b.startTime);
            expect(Math.max(gap1, gap2)).toBeGreaterThanOrEqual(
              state.constraints.breakMinutes
            );
          }
        }

        // No overlap with active CourseSlots in that week
        for (const slot of state.courseSlots) {
          if (slot.dayOfWeek !== dow || !slot.weeks.includes(week)) continue;
          const pStart = periodsMap.get(slot.startPeriod)!;
          const pEnd = periodsMap.get(slot.endPeriod)!;
          const cStart = combineDateAndTime(dateStr, pStart.startTime);
          const cEnd = combineDateAndTime(dateStr, pEnd.endTime);
          expect(overlaps(bStart, bEnd, cStart, cEnd)).toBe(false);
        }

        // No overlap with UnavailableSlots
        for (const u of state.constraints.unavailableSlots) {
          if (u.date && u.date !== dateStr) continue;
          if (u.dayOfWeek && u.dayOfWeek !== dow) continue;
          const uStart = combineDateAndTime(dateStr, u.startTime);
          const uEnd = combineDateAndTime(dateStr, u.endTime);
          expect(overlaps(bStart, bEnd, uStart, uEnd)).toBe(false);
        }

        // No overlap with FixedEvents
        for (const fe of state.fixedEvents) {
          expect(overlaps(b.startTime, b.endTime, fe.startTime, fe.endTime)).toBe(
            false
          );
        }

        dailyTotals.set(dateStr, (dailyTotals.get(dateStr) ?? 0) + dur);
      }

      for (const total of dailyTotals.values()) {
        expect(total).toBeLessThanOrEqual(state.constraints.maxDailyMinutes);
      }

      // Scheduled tasks have exact total duration match
      for (const task of state.tasks.filter((t) => t.status === 'scheduled')) {
        const sum = state.blocks
          .filter((b) => b.taskId === task.id)
          .reduce((acc, b) => acc + minutesBetween(b.startTime, b.endTime), 0);
        expect(sum).toBe(task.estimatedMinutes);
      }
    }
  });
});

describe('Replay Library (FR-313, AC-06, AC-10)', () => {
  const fixedNow = new Date(2026, 10, 11, 10, 0, 0); // Wed 2026-11-11
  const demoState = createDemoState(fixedNow);
  const ctx = {
    courses: demoState.courses,
    tasks: demoState.tasks,
    courseSlots: demoState.courseSlots,
    settings: demoState.settings,
    now: fixedNow,
  };

  it('exports quick-fill DEMO_AI_PROMPTS', () => {
    expect(DEMO_AI_PROMPTS.parse_task.length).toBeGreaterThanOrEqual(1);
    expect(DEMO_AI_PROMPTS.parse_adjustment.length).toBeGreaterThanOrEqual(4);
  });

  it('fuzzy matches parse_task for 计组实验二报告 and generic study phrases, and rejects gibberish', () => {
    const res = matchReplayResponse(
      'parse_task',
      '计组实验二报告，下周五前写完，大约4小时',
      ctx
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.fromReplay).toBe(true);

    const draft = res.data as ParsedTaskDraft;
    const expectedNextFri = formatLocalDateTime(
      combineDateAndTime(addDays(getWeekMonday(fixedNow), 11), '23:59')
    );
    expect(draft.title).toBe('计组实验二报告');
    expect(draft.courseId).toBe('course-co');
    expect(draft.deadline).toBe(expectedNextFri);
    expect(draft.estimatedMinutes).toBe(240);
    expect(draft.splittable).toBe(true);
    expect(draft.priority).toBe('high');

    // Generic homework phrase
    const generic = matchReplayResponse(
      'parse_task',
      '操作系统课后作业，明天提交，预计 1.5 小时',
      ctx
    );
    expect(generic.ok).toBe(true);
    if (generic.ok) {
      const gDraft = generic.data as ParsedTaskDraft;
      expect(gDraft.courseId).toBe('course-os');
      expect(gDraft.estimatedMinutes).toBe(90);
    }

    // Nonsensical / gibberish rejected with replay_miss
    for (const bad of ['', 'a', 'asdfghjkl', '无法解析的内容', '今天天气真不错']) {
      const miss = matchReplayResponse('parse_task', bad, ctx);
      expect(miss.ok).toBe(false);
      if (!miss.ok) {
        expect(miss.reason).toBe('replay_miss');
      }
    }
  });

  it('splits tasks (JSON or plain text) into 2-4 subtasks (30-90m each) summing EXACTLY to estimatedMinutes', () => {
    const testMinutes = [90, 120, 150, 180, 240, 255, 300, 360];

    for (const mins of testMinutes) {
      const jsonInput = JSON.stringify({
        id: 't-1',
        title: '计组实验二报告',
        estimatedMinutes: mins,
      });
      const res = matchReplayResponse('split_task', jsonInput, ctx);
      expect(res.ok).toBe(true);
      if (!res.ok) continue;

      const split = res.data as TaskSplitSuggestion;
      expect(split.subtasks.length).toBeGreaterThanOrEqual(2);
      expect(split.subtasks.length).toBeLessThanOrEqual(4);
      const sum = split.subtasks.reduce((acc, s) => acc + s.estimatedMinutes, 0);
      expect(sum).toBe(mins);
      for (const sub of split.subtasks) {
        expect(sub.estimatedMinutes).toBeGreaterThanOrEqual(30);
        expect(sub.estimatedMinutes).toBeLessThanOrEqual(90);
        expect(sub.title.length).toBeGreaterThan(2);
      }
    }

    // Plain text format
    const textRes = matchReplayResponse(
      'split_task',
      '软件工程需求文档 3小时',
      ctx
    );
    expect(textRes.ok).toBe(true);
    if (textRes.ok) {
      const split = textRes.data as TaskSplitSuggestion;
      const sum = split.subtasks.reduce((acc, s) => acc + s.estimatedMinutes, 0);
      expect(sum).toBe(180);
    }
  });

  it('matches all 4 adjustment scenarios and rejects unparseable input cleanly (AC-06)', () => {
    // 1. 周三晚上不行
    const wed = matchReplayResponse('parse_adjustment', '周三晚上不行', ctx);
    expect(wed.ok).toBe(true);
    if (wed.ok) {
      const plan = wed.data as AdjustmentPlan;
      expect(plan.actions[0]).toMatchObject({
        type: 'add_unavailable',
        dayOfWeek: 3,
        startTime: '18:00',
        endTime: '22:00',
      });
    }

    // 2. 周四下午没课了
    const thu = matchReplayResponse('parse_adjustment', '周四下午没课了', ctx);
    expect(thu.ok).toBe(true);
    if (thu.ok) {
      const plan = thu.data as AdjustmentPlan;
      expect(plan.actions[0]).toMatchObject({
        type: 'cancel_course_slot',
        dayOfWeek: 4,
        week: 10,
        scope: 'this_week',
      });
    }

    // 3. 把报告提前两天
    const tasksWithReport = [
      ...demoState.tasks,
      {
        id: 'task-report-1',
        title: '计组实验二报告',
        courseId: 'course-co',
        deadline: '2026-11-20T23:59:00',
        estimatedMinutes: 240,
        splittable: true,
        priority: 'high' as const,
        timePreference: 'any' as const,
        notes: '',
        status: 'pending' as const,
        source: 'manual' as const,
      },
    ];
    const adv = matchReplayResponse('parse_adjustment', '把实验报告提前两天', {
      ...ctx,
      tasks: tasksWithReport,
    });
    expect(adv.ok).toBe(true);
    if (adv.ok) {
      const plan = adv.data as AdjustmentPlan;
      expect(plan.actions[0]).toMatchObject({
        type: 'update_task',
        taskId: 'task-report-1',
        patch: {
          deadline: '2026-11-18T23:59:00',
        },
      });
    }

    // 4. 今晚不想学数学
    const tonight = matchReplayResponse('parse_adjustment', '今晚不想学数学', ctx);
    expect(tonight.ok).toBe(true);
    if (tonight.ok) {
      const plan = tonight.data as AdjustmentPlan;
      expect(plan.actions[0]).toMatchObject({
        type: 'add_unavailable',
        date: '2026-11-11',
        startTime: '19:00',
        endTime: '22:00',
      });
    }

    // 5. Unparseable / gibberish -> AC-06 rejection
    for (const bad of ['asdfghjkl', '今天中午吃什么', '无法解析', '']) {
      const miss = matchReplayResponse('parse_adjustment', bad, ctx);
      expect(miss.ok).toBe(false);
      if (!miss.ok) {
        expect(miss.reason).toBe('replay_miss');
        expect(miss.message).toBe(
          '无法理解该调整指令，请换一种具体表述（如“周三晚上不行”或“把报告提前两天”）'
        );
      }
    }
  });
});
